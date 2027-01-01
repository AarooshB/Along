/**
 * Schedule intake service: text / staff thread → verified constraints → solver draft.
 *
 * `analyze` runs the deterministic pipeline (plus the optional model extractor) against THIS company's
 * roster. `generate` turns an analysis into a draft. Because the analysis can round-trip through a client
 * (dashboard), `generate` re-checks every constraint it would use against the current company roster and
 * the analysis' own messages before building the request; failures are dropped and reported.
 */
import { z } from "zod";
import type { StaffText } from "../../channels/staffTexts";
import type {
  CompanyProfileService, Employee, EmployeeDirectory, ScheduleRequest, ScheduleResult, SchedulingService, ServiceContext,
} from "../../contracts";
import { ServiceError } from "../../contracts/errors";
import { dateSchema, endTimeSchema, weekdaySchema } from "../../contracts/schemas";
import type { LLMClient } from "../../harness/types";
import { addDays, dateInTimezone, nextMonday } from "../../util/dates";
import { looksLikeThread, runIntake, toScheduleRequest } from "./index";
import { MAX_INTAKE_CHARS, MAX_INTAKE_CONSTRAINTS, MAX_INTAKE_MESSAGES } from "./limits";
import { createModelExtractor } from "./modelExtractor";
import { reviewStaffHistory, type StaffReview, type StaffReviewOptions } from "./staffHistory";
import type { ExtractedConstraint, IntakeContext, IntakeMessageInput, IntakeMode, IntakeResult } from "./types";

export interface AnalyzeInput {
  mode?: IntakeMode;
  text?: string;
  messages?: IntakeMessageInput[];
  weekStart?: string;
  periodEnd?: string;
  /** Per-call switch; the model only runs when the service was created with useModel too. */
  useModel?: boolean;
  /** Trusted display name of the caller (from the resolved actor, never from a request body). */
  actorName?: string;
  /** Trusted reference clock for a previously approved input, set only by the caller. */
  referenceTime?: Date;
  /** Chat requests anchor explicitly qualified weekdays to the sender's company-local date. */
  anchorExplicitWeeks?: boolean;
}

/** An analysis as received back from a client: `request` is ignored and rebuilt server-side. */
export type IntakeResultInput = Omit<IntakeResult, "request"> & { request?: unknown };

export interface GenerateInput {
  intake: IntakeResultInput;
  /** needs_confirmation constraints the manager explicitly approved. */
  confirmedConstraintIds?: string[];
}

export interface DroppedConstraint {
  id: string;
  reason: string;
}

export interface GenerateOutput {
  request: ScheduleRequest;
  schedule: ScheduleResult;
  dropped: DroppedConstraint[];
}

export interface IntakeService {
  analyze(ctx: ServiceContext, input: AnalyzeInput): Promise<IntakeResult>;
  /** Internal only. The manager cannot provide or override staff sender identities. */
  analyzeStaff(ctx: ServiceContext, rows: Iterable<StaffText>, options: Omit<StaffReviewOptions, "companyId">): Promise<StaffReview>;
  generate(ctx: ServiceContext, input: GenerateInput): Promise<GenerateOutput>;
}

export interface IntakeServiceOptions {
  scheduling: SchedulingService;
  employees: EmployeeDirectory;
  companyProfile: CompanyProfileService;
  llm?: LLMClient;
  clock: () => Date;
  useModel: boolean;
}

const MANAGER_ROLE = /manager|director|owner|administrator/i;

// ───────────── Wire schemas (HTTP + direct tool input) ─────────────

export const intakeModeSchema = z.enum(["manager_request", "group_thread"]);
export const intakeMessageInputSchema = z.strictObject({
  speaker: z.string().trim().min(1).max(160),
  text: z.string().min(1).max(4000),
  sentAt: z.string().max(64).optional(),
});
export const intakeTextSchema = z.string().trim().min(1).max(MAX_INTAKE_CHARS);
export const intakeMessagesSchema = z.array(intakeMessageInputSchema).min(1).max(MAX_INTAKE_MESSAGES)
  .refine((messages) => messages.reduce((total, message) => total + message.text.length, 0) <= MAX_INTAKE_CHARS,
    `Staff messages may contain up to ${MAX_INTAKE_CHARS} characters in total.`);

export const analyzeBodySchema = z.strictObject({
  mode: intakeModeSchema.optional(),
  text: intakeTextSchema.optional(),
  messages: intakeMessagesSchema.optional(),
  weekStart: dateSchema.optional(),
  periodEnd: dateSchema.optional(),
  useModel: z.boolean().optional(),
}).refine((b) => (b.text === undefined) !== (b.messages === undefined), "Provide either text or messages");

const constraintSchema = z.object({
  id: z.string().min(1).max(100),
  kind: z.enum(["unavailable", "available_only", "prefers", "avoids", "swap_or_cover"]),
  status: z.enum(["apply", "needs_confirmation", "rejected"]),
  reason: z.string().max(1000).optional(),
  employeeRef: z.string().max(200),
  employeeId: z.string().max(160).optional(),
  employeeName: z.string().max(160).optional(),
  messageIndex: z.number().int().min(0),
  speaker: z.string().max(200).nullable(),
  evidence: z.string().min(1).max(MAX_INTAKE_CHARS),
  date: dateSchema.optional(),
  weekday: weekdaySchema.optional(),
  start: endTimeSchema.optional(),
  end: endTimeSchema.optional(),
  origin: z.enum(["rule", "model"]),
});

export const intakeResultSchema = z.object({
  mode: intakeModeSchema,
  messages: z.array(z.object({
    index: z.number().int().min(0),
    speaker: z.string().max(200).nullable(),
    sentAt: z.string().max(64).optional(),
    text: z.string().max(MAX_INTAKE_CHARS),
  })).max(MAX_INTAKE_MESSAGES),
  period: z.object({ weekStart: dateSchema, periodEnd: dateSchema }),
  constraints: z.array(constraintSchema).max(MAX_INTAKE_CONSTRAINTS),
  questions: z.array(z.object({ messageIndex: z.number().int().nullable(), text: z.string().max(2000) })).max(MAX_INTAKE_CONSTRAINTS),
  ignoredMessageIndexes: z.array(z.number().int()).max(MAX_INTAKE_MESSAGES),
  /** Ignored by generate (rebuilt server-side). */
  request: z.unknown().optional(),
  model: z.object({ used: z.boolean(), messagesSent: z.number().int(), error: z.string().optional() }),
});

export const generateBodySchema = z.strictObject({
  intake: intakeResultSchema,
  confirmedConstraintIds: z.array(z.string().min(1).max(100)).max(500).optional(),
});

type _IntakeSchemaCheck = z.infer<typeof intakeResultSchema> extends IntakeResultInput ? true : never;
const _intakeSchemaCheck: _IntakeSchemaCheck = true;
void _intakeSchemaCheck;

// ───────────── Service ─────────────

export function createIntakeService(opts: IntakeServiceOptions): IntakeService {
  const extractor = opts.llm ? createModelExtractor(opts.llm) : undefined;

  const roster = async (ctx: ServiceContext): Promise<Employee[]> => opts.employees.listEmployees(ctx);

  return {
    async analyzeStaff(ctx, rows, options) {
      managerOnly(ctx);
      return reviewStaffHistory(rows, await roster(ctx), { ...options, companyId: ctx.companyId });
    },

    async analyze(ctx, input) {
      managerOnly(ctx);
      if (!input.text?.trim() && !input.messages?.length) {
        throw new ServiceError("invalid_input", "Paste the staff messages or provide them as a list.");
      }
      if ((input.text && !intakeTextSchema.safeParse(input.text).success) ||
          (input.messages && !intakeMessagesSchema.safeParse(input.messages).success)) {
        throw new ServiceError("invalid_input", `Paste up to ${MAX_INTAKE_MESSAGES} messages and ${MAX_INTAKE_CHARS} characters at a time.`);
      }
      const profile = await opts.companyProfile.getCompanyProfile(ctx);
      if (!profile || profile.companyId !== ctx.companyId) {
        throw new ServiceError("not_found", "The company needs a scheduling timezone on file.");
      }
      const now = input.referenceTime ?? opts.clock();
      const weekStart = input.weekStart ?? nextMonday(dateInTimezone(now, profile.timezone));
      const periodEnd = input.periodEnd ?? addDays(weekStart, 6);
      if (periodEnd < weekStart || periodEnd > addDays(weekStart, 27)) {
        throw new ServiceError("invalid_input", "Choose a scheduling period of 1 to 28 days.");
      }
      const employees = await roster(ctx);
      const mode: IntakeMode = input.mode ??
        (input.messages?.length ? "group_thread" : looksLikeThread(input.text ?? "") ? "group_thread" : "manager_request");
      const managerEmployeeIds = employees
        // Primary role only: a barista who is *qualified* to cover as shift manager does not
        // get authority to set other people's availability.
        .filter((e) => MANAGER_ROLE.test(e.role ?? ""))
        .map((e) => e.id);
      const actorEmployee = employees.find((e) => e.id === ctx.actor.employeeId);
      if (actorEmployee && ctx.actor.role === "manager" && !managerEmployeeIds.includes(actorEmployee.id)) {
        managerEmployeeIds.push(actorEmployee.id);
      }
      const intakeCtx: IntakeContext = {
        mode,
        roster: employees,
        managerEmployeeIds,
        actorName: actorEmployee?.name ?? personName(input.actorName) ?? "Manager",
        timezone: profile.timezone,
        now,
        anchorExplicitWeeks: input.anchorExplicitWeeks,
        period: { weekStart, periodEnd },
      };
      const useModel = opts.useModel && input.useModel !== false && extractor !== undefined;
      return runIntake({ mode, text: input.text, messages: input.messages }, intakeCtx, useModel ? extractor : undefined);
    },

    async generate(ctx, { intake, confirmedConstraintIds = [] }) {
      managerOnly(ctx);
      const employees = await roster(ctx);
      const byId = new Map(employees.map((e) => [e.id, e]));
      const byMessageIndex = new Map(intake.messages.map((m) => [m.index, m]));
      const confirmed = new Set(confirmedConstraintIds);
      const dropped: DroppedConstraint[] = [];
      const used: ExtractedConstraint[] = [];
      for (const c of intake.constraints) {
        if (c.status !== "apply" && !confirmed.has(c.id)) continue;
        const reason = rejectReason(c, byMessageIndex, byId);
        if (reason) {
          dropped.push({ id: c.id, reason });
          continue;
        }
        used.push({ ...c, employeeName: byId.get(c.employeeId!)!.name });
      }
      const request: ScheduleRequest = toScheduleRequest(used, intake.period, [...confirmed]);
      const schedule = await opts.scheduling.generateSchedule(ctx, request);
      return { request, schedule, dropped };
    },
  };
}

/** Re-check a client-supplied constraint before it is used. Returns why it must be dropped, if so. */
function rejectReason(c: ExtractedConstraint, messages: Map<number, IntakeResult["messages"][number]>, roster: Map<string, Employee>): string | undefined {
  if (c.status === "rejected") return "Rejected constraints are never applied.";
  if (c.kind === "swap_or_cover") return "Swap and cover offers are never applied automatically.";
  if (!c.employeeId || !roster.has(c.employeeId)) return "The employee is not on this company's roster.";
  const message = messages.get(c.messageIndex);
  if (!message) return "The source message is missing.";
  if (!c.evidence.trim() || !message.text.includes(c.evidence)) return "The evidence is not a quote from the source message.";
  return undefined;
}

function managerOnly(ctx: ServiceContext) {
  if (ctx.actor.role !== "manager") throw new ServiceError("permission_denied", "Reading staff messages into a schedule requires a manager.");
}

/** "Maya Chen (Shift Manager)" → "Maya Chen". */
function personName(displayName: string | undefined): string | undefined {
  const name = displayName?.replace(/\s*\(.*\)\s*$/, "").trim();
  return name || undefined;
}

// ───────────── Shared rendering helpers (tool summary + reply guard) ─────────────

export function describeConstraint(c: ExtractedConstraint): string {
  const who = c.employeeName ?? c.employeeRef;
  const what = {
    unavailable: "unavailable",
    available_only: "only available",
    prefers: "prefers",
    avoids: "would rather not work",
    swap_or_cover: "offered to swap/cover",
  }[c.kind];
  const when = c.date ?? c.weekday ?? "every day";
  const time = c.start && c.end ? ` ${c.start}–${c.end}` : c.start ? ` from ${c.start}` : c.end ? ` until ${c.end}` : "";
  return `${who} ${what} ${when}${time}`;
}

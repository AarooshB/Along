import { canonicalJson } from "../harness/executionLedger";
import type { RoutedCall } from "../harness/agent";
import type { HarnessActor, ToolContext, ToolVerification } from "../harness/types";
import type { ScheduleResult, SchedulingService } from "../contracts";
import { ServiceError } from "../contracts/errors";
import { agentScheduleRequestSchema, scheduleIdSchema, scheduleRequestSchema } from "../contracts/schemas";
import { scheduleDraftSchema, scheduleResultSchema, solverValidationSchema } from "../contracts/schedulingSchemas";
import { errorForPeople, type ReplyGuardResult } from "../harness/replyGuard";
import { defineTool, ToolInputError } from "../harness/toolRegistry";
import { looksLikeThread } from "../scheduling/intake";
import type { ToolResultSummary } from "../harness/types";
import { describeConstraint, type IntakeService } from "../scheduling/intake/service";
import type { ExtractedConstraint, IntakeQuestion } from "../scheduling/intake/types";
import { serviceCtx } from "./common";
import { needsAbsenceDate, schedulingIntent } from "./schedulingIntent";
import { asksForLatestScheduleDraft } from "./savedScheduleQuery";

export function createScheduleTools(service: SchedulingService, options: {
  intake?: IntakeService;
  timezoneOf: (companyId: string) => Promise<string>;
}) {
  return [
    defineTool({
      name: "generate_schedule",
      description:
        "Create a new staff schedule draft or regenerate it with changes. Loads the roster and shifts automatically. " +
        "Use the exact start and inclusive end for a date range. Use weekday for named days within a week. " +
        "unavailability means the employee CANNOT work. availabilityLimits means the employee CAN ONLY work within those hours. " +
        'Examples: "Sam only mornings" -> availabilityLimits [{employee:"Sam",end:"12:00"}]. ' +
        '"Sam off Tuesday" -> unavailability [{employee:"Sam",weekday:"tuesday"}].',
      inputSchema: scheduleRequestSchema,
      agentInputSchema: agentScheduleRequestSchema,
      outputSchema: scheduleResultSchema,
      allowedRoles: ["manager"],
      mutating: true,
      resultKind: "schedule",
      examples: SCHEDULE_EXAMPLES,
      groundAgentInput: (input, ctx) => {
        if (ctx.conversation && looksLikeThread(ctx.conversation.userMessage)) {
          throw new ToolInputError("The user pasted staff messages. Call schedule_from_messages instead; it reads them itself.");
        }
        if (ctx.conversation && asksForLatestScheduleDraft(ctx.conversation.userMessage)) {
          throw new ToolInputError("This asks to see the latest saved draft. Call get_schedule to read it.");
        }
        return schedulingIntent(input, ctx, options);
      },
      execute: (input, ctx) => service.generateSchedule(serviceCtx(ctx), input),
      formatForModel: summarizeSchedule,
    }),
    defineTool({
      name: "get_schedule",
      description: "Read a previously saved draft when asked to show a draft. Do not use when asked to make a new schedule. Pass its scheduleId if given.",
      inputSchema: scheduleIdSchema,
      outputSchema: scheduleDraftSchema,
      resultKind: "schedule_draft",
      execute: async ({ scheduleId }, ctx) => {
        if (ctx.actor.group && ctx.source === "agent") {
          throw new ServiceError("permission_denied", "Please ask about one day in the group or request the draft privately.");
        }
        const draft = await service.getDraft(serviceCtx(ctx), scheduleId);
        if (!draft) throw new ServiceError("not_found", scheduleId === undefined
          ? "No schedule draft is saved for this company."
          : `Schedule draft #${scheduleId} was not found for this company.`);
        // Notes can include the source of a staffing constraint from a private text.
        return ctx.actor.group ? { ...draft, result: { ...draft.result, notes: [] } } : draft;
      },
      formatForModel: (draft) => summarizeSchedule(draft.result),
    }),
    defineTool({
      name: "validate_schedule",
      description: "Check coverage and constraints of an existing saved draft. Pass scheduleId if specified. Omit to check the latest draft.",
      inputSchema: scheduleIdSchema,
      outputSchema: solverValidationSchema,
      allowedRoles: ["manager"],
      resultKind: "schedule_validation",
      execute: ({ scheduleId }, ctx) => service.validateDraft(serviceCtx(ctx), scheduleId),
      formatForModel: (r) => JSON.stringify({
        valid: r.validation.valid,
        complete: r.validation.complete,
        unfilledPositions: r.validation.unfilledRequirements.reduce((sum, item) => sum + item.required - item.assigned, 0),
        constraintViolations: r.validation.constraintViolations.slice(0, 10),
      }),
    }),
  ] as const;
}

/** Saved drafts can be independently reopened through both the local and HTTP scheduling contracts. */
export async function verifySchedule(service: SchedulingService, result: ScheduleResult, ctx: ToolContext): Promise<ToolVerification> {
  if (result.draftId == null) return { status: "verified", evidence: { persisted: false, solverStatus: result.status } };
  const draft = await service.getDraft(serviceCtx(ctx), result.draftId);
  const matches = draft && draft.id === result.draftId && draft.companyId === ctx.actor.companyId &&
    draft.result.weekStart === result.weekStart && draft.result.periodEnd === result.periodEnd &&
    canonicalJson(draft.result.assignments) === canonicalJson(result.assignments) && draft.result.status === result.status;
  return matches
    ? { status: "verified", evidence: { draftId: draft.id, solverStatus: result.status, persisted: true } }
    : { status: "uncertain", evidence: { summary: "The scheduler returned a draft ID, but the saved assignments could not be verified." } };
}

function shortage(u: ScheduleResult["unfilledShifts"][number]): string {
  const roles = u.missingRoles?.map((m) => `${m.required - m.assigned} ${m.role}`).join(", ");
  return `${u.date} ${u.label ?? ""} ${u.start}–${u.end}: ${u.assigned}/${u.required} staffed` +
    (roles ? ` (missing ${roles})` : "");
}

export function summarizeSchedule(r: ScheduleResult): string {
  return JSON.stringify({
    status: r.status,
    feasible: r.feasible,
    message: r.message,
    weekStart: r.weekStart,
    periodEnd: r.periodEnd,
    savedDraftId: r.draftId ?? null,
    savedAsDraft: r.draftId != null,
    draftStatus: r.draftStatus,
    totalHours: r.totalHours,
    requiredHours: r.requiredHours,
    unfilledShiftCount: r.unfilledShifts.length,
    unfilledShifts: r.unfilledShifts.slice(0, 12).map(shortage),
    employeeCount: r.hoursByEmployee.length,
    hoursByEmployee: r.hoursByEmployee.slice(0, 24).map((h) => `${h.name}: ${Number(h.hours.toFixed(2))}h`),
    noteCount: r.notes?.length ?? 0,
    notes: r.notes?.slice(0, 8),
  });
}

/** Schedule-only replies use the actual data so a model cannot claim coverage or invent assignments. */
export function checkSchedulingReply(reply: string, results: ToolResultSummary[], text: string): ReplyGuardResult {
  const names = ["generate_schedule", "get_schedule", "validate_schedule", "schedule_from_messages", "schedule_from_staff_texts"];
  const last = results.filter((result) => names.includes(result.tool)).at(-1);
  if (!last || results.some((result) => result.ok && !names.includes(result.tool) && result.tool !== "get_company_profile")) return { reply };
  const corrected = (actual: string): ReplyGuardResult =>
    ({ reply: actual, reason: "rendered verified scheduling outcome" });
  if (last.status === "awaiting_approval") return { reply };

  const fromMessages = last.tool === "schedule_from_messages" || last.tool === "schedule_from_staff_texts";
  if (!fromMessages && needsAbsenceDate(text)) return corrected("Which day does the employee need off?");

  if (!last.ok) {
    if (last.tool === "generate_schedule" && last.errorType !== "execution_error" && !/\b(saved|created|generated|ready|done|fully staffed)\b/i.test(reply) &&
        /\?|\b(manager|confirm|missing|need|requires|can't|cannot|couldn't|could not)\b/i.test(reply)) return { reply };
    return corrected(errorForPeople(last.error?.replace(/^Invalid arguments for "[^"]+": /, "") ?? "") ||
      "I couldn't make that schedule. Tell me which dates to cover and who is off, and I'll try again.");
  }
  if (last.tool === "validate_schedule") {
    const check = solverValidationSchema.parse(last.output).validation;
    const missing = check.unfilledRequirements.reduce((sum, requirement) => sum + requirement.required - requirement.assigned, 0);
    const validation = check.complete
      ? "Validation passed. Every required position is covered and the assignments respect the stored constraints."
      : check.valid
        ? `The assignments respect the stored constraints. The draft remains incomplete with ${missing} unfilled position(s).`
        : `Validation found ${check.constraintViolations.length} constraint violation(s). ${check.constraintViolations[0]?.message ?? ""}`;
    return corrected(validation);
  }

  const lines: string[] = [];
  let r: ScheduleResult;
  if (fromMessages) {
    // Rendered only from verified data: constraints that were applied, open questions, and the solver outcome.
    const out = last.output as {
      intake: { constraints: ExtractedConstraint[]; questions: IntakeQuestion[]; model?: { error?: string } };
      schedule: unknown;
      dropped?: { id: string }[];
      staffTexts?: { omitted?: number };
    };
    const source = last.tool === "schedule_from_staff_texts" ? "staff texts" : "messages";
    const dropped = new Set((out.dropped ?? []).map((d) => d.id));
    const applied = out.intake.constraints.filter((c) => c.status === "apply" && !dropped.has(c.id));
    const rejected = out.intake.constraints.filter((c) => c.status === "rejected").length;
    lines.push(applied.length
      ? `Applied from the messages:\n${applied.slice(0, 12).map((c) => `- ${describeConstraint(c)}`).join("\n")}`
      : "No constraints from the messages could be applied automatically.");
    if (applied.length > 12) lines.push(`Applied ${applied.length - 12} more constraints. See Schedule Planner for the full list.`);
    if (out.intake.questions.length) {
      lines.push(`Needs your confirmation:\n${out.intake.questions.slice(0, 8).map((q) => `- ${q.text}`).join("\n")}`);
      if (out.intake.questions.length > 8) lines.push(`${out.intake.questions.length - 8} more questions need your review.`);
    }
    if (rejected) lines.push(`${rejected} statement(s) were not used.`);
    if (out.intake.model?.error) lines.push(`The model could not review all the ${source}. Check the draft against them.`);
    if (out.staffTexts?.omitted) lines.push(`${out.staffTexts.omitted} older staff text(s) omitted for space. Active restrictions and open questions are included.`);
    r = scheduleResultSchema.parse(out.schedule);
  } else {
    r = last.tool === "get_schedule" ? scheduleDraftSchema.parse(last.output).result : scheduleResultSchema.parse(last.output);
  }
  lines.push(r.message);
  if (r.draftId != null) lines.push(`Draft #${r.draftId} covers ${r.weekStart}${r.periodEnd ? ` through ${r.periodEnd}` : ""}.`);
  if (r.notes?.length && !fromMessages) lines.push(...r.notes);
  if (r.draftStatus === "incomplete") {
    lines.push(...r.unfilledShifts.slice(0, 6).map((u) => `- ${shortage(u)}. ${u.reason}`));
    if (r.unfilledShifts.length > 6) lines.push(`${r.unfilledShifts.length - 6} more shifts have gaps. See Schedule Planner for the full list.`);
  }
  if (last.tool === "get_schedule" || (r.feasible && /\b(list|show|who|assignments|every shift)\b/i.test(text))) {
    lines.push(...r.assignments.slice(0, 28).map((s) =>
      `- ${s.date} ${s.label ?? ""} ${s.start}–${s.end}: ${s.employeeNames.join(", ")}`));
    if (r.assignments.length > 28) lines.push("See Schedule Planner for all assignments.");
  }
  return corrected(lines.join("\n"));
}

export function routeSavedSchedule({ actor, text, offeredTools }: { actor: HarnessActor; text: string; offeredTools: string[] }): RoutedCall[] | undefined {
  if (actor.group || !offeredTools.includes("get_schedule") || !asksForLatestScheduleDraft(text)) return undefined;
  return [{ name: "get_schedule", arguments: {}, renderAnswer: (result) => checkSchedulingReply("", [result], text).reply }];
}

const SCHEDULE_EXAMPLES = [
  { label: "Next week", input: {} },
  { label: "Specific period", input: { weekStart: "2026-11-30", periodEnd: "2026-12-06" } },
  {
    label: "Preview an impossible shift",
    input: {
      employees: [
        { id: "preview-a", name: "Alex", maxHours: 16, availability: [{ day: "monday", start: "08:00", end: "18:00" }] },
      ],
      shifts: [{ id: "preview-opening", date: "2026-11-30", start: "09:00", end: "12:00", requiredEmployees: 2 }],
      saveDraft: false,
    },
  },
];

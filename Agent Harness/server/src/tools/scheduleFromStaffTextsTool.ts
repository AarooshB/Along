/**
 * Manager-only schedule draft from the company's verified staff inbox. The model may name a
 * period from the request. It cannot provide identities, select messages or override evidence.
 */
import { ServiceError } from "../contracts/errors";
import type { CompanyProfileService } from "../contracts";
import { schedulePeriodSchema, scheduleRequestSchema } from "../contracts/schemas";
import { defineTool } from "../harness/toolRegistry";
import type { StaffTextStore } from "../channels/staffTexts";
import type { IntakeService } from "../scheduling/intake/service";
import type { StaffReview } from "../scheduling/intake/staffHistory";
import { addDays, dateInTimezone, nextMonday } from "../util/dates";
import { serviceCtx } from "./common";
import { periodNamed, summarizeIntake, type ScheduleFromMessagesOutput } from "./scheduleFromMessagesTool";

export const SCHEDULE_FROM_STAFF_TEXTS = "schedule_from_staff_texts";

export interface ScheduleFromStaffTextsOutput extends ScheduleFromMessagesOutput {
  /** Active constraints and questions always have evidence. Only optional raw history can be omitted. */
  staffTexts: StaffReview["staffTexts"];
}

export function createScheduleFromStaffTextsTool(deps: {
  intake: IntakeService;
  staffTexts: StaffTextStore;
  companyProfile: CompanyProfileService;
  defaultTimezone: string;
}) {
  return defineTool({
    name: SCHEDULE_FROM_STAFF_TEXTS,
    description:
      "Build a schedule draft from staff availability texts, standing limits, time off and corrections. " +
      "Use when the manager asks to make or update the schedule from staff texts, messages, requests or availability. " +
      "Only pass weekStart/periodEnd if the manager names the period.",
    inputSchema: schedulePeriodSchema,
    allowedRoles: ["manager"],
    mutating: true,
    resultKind: "schedule_intake",
    examples: [{ label: "Next week from staff texts", input: {} }],
    execute: async (input, ctx): Promise<ScheduleFromStaffTextsOutput> => {
      const service = serviceCtx(ctx);
      const named = ctx.source !== "agent" || periodNamed(ctx.conversation?.userMessage ?? "", input.weekStart);
      const profile = await deps.companyProfile.getCompanyProfile(service);
      if (!profile || profile.companyId !== service.companyId) {
        throw new ServiceError("not_found", "The company needs a scheduling timezone on file.");
      }
      const timezone = profile.timezone ?? deps.defaultTimezone;
      const weekStart = (named ? input.weekStart : undefined) ?? nextMonday(dateInTimezone(ctx.now, timezone));
      const periodEnd = (named ? input.periodEnd : undefined) ?? addDays(weekStart, 6);
      const rows = deps.staffTexts.history(service.companyId, ctx.now.toISOString());
      const { intake, staffTexts } = await deps.intake.analyzeStaff(service, rows, {
        now: ctx.now, timezone, period: { weekStart, periodEnd },
      });
      if (!staffTexts.count) {
        throw new ServiceError(
          "not_found",
          "No staff availability texts apply to that period. Staff can text their availability or you can make a draft without the texts.",
        );
      }
      if (!scheduleRequestSchema.safeParse(intake.request).success) {
        throw new ServiceError("invalid_input", "The verified staff limits don't fit in one schedule. Try a shorter scheduling period.");
      }
      const generated = await deps.intake.generate(service, { intake, confirmedConstraintIds: [] });
      return {
        intake: { ...intake, request: generated.request },
        schedule: generated.schedule,
        dropped: generated.dropped,
        staffTexts,
      };
    },
    formatForModel: (out) => summarizeIntake(out),
  });
}

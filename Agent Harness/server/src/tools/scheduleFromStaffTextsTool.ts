/**
 * schedule_from_staff_texts (manager only): build a schedule draft from the availability texts
 * staff sent over iMessage. The texts are read from the company's StaffTextStore (scoped by the
 * trusted companyId) and go through the SAME intake pipeline as a pasted group thread, so
 * speaker attribution, hedges, swaps and grounding rules all apply. The solver makes the
 * assignments; the model only chooses the period when the manager named one.
 */
import { ServiceError } from "../contracts/errors";
import type { CompanyProfileService } from "../contracts";
import { schedulePeriodSchema } from "../contracts/schemas";
import { defineTool } from "../harness/toolRegistry";
import { localWallClock } from "../channels/classifyStaffText";
import type { StaffTextStore } from "../channels/staffTexts";
import type { IntakeService } from "../scheduling/intake/service";
import { addDays, dateInTimezone, nextMonday } from "../util/dates";
import { serviceCtx } from "./common";
import { periodNamed, summarizeIntake, type ScheduleFromMessagesOutput } from "./scheduleFromMessagesTool";

export const SCHEDULE_FROM_STAFF_TEXTS = "schedule_from_staff_texts";

/** Texts sent up to this many days before the period starts are still considered. */
export const STAFF_TEXT_LOOKBACK_DAYS = 28;

export interface ScheduleFromStaffTextsOutput extends ScheduleFromMessagesOutput {
  staffTexts: { count: number; since: string };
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
      "Build a schedule draft from the availability texts staff sent to the assistant by iMessage (time off, can't work, " +
      "only mornings, swap offers). Use when the manager asks to make or update the schedule using the staff's texts, " +
      "messages, requests or availability. Only pass weekStart/periodEnd if the manager names the period.",
    inputSchema: schedulePeriodSchema,
    allowedRoles: ["manager"],
    mutating: true,
    resultKind: "schedule_intake",
    examples: [{ label: "Next week from staff texts", input: {} }],
    execute: async (input, ctx): Promise<ScheduleFromStaffTextsOutput> => {
      const service = serviceCtx(ctx);
      const fromAgent = ctx.source === "agent";
      const named = !fromAgent || periodNamed(ctx.conversation?.userMessage ?? "", input.weekStart);
      const profile = await deps.companyProfile.getCompanyProfile(service).catch(() => null);
      const timezone = profile?.timezone ?? deps.defaultTimezone;
      const weekStart = (named ? input.weekStart : undefined) ?? nextMonday(dateInTimezone(ctx.now, timezone));
      const periodEnd = named ? input.periodEnd : undefined;

      const since = addDays(weekStart, -STAFF_TEXT_LOOKBACK_DAYS);
      const texts = deps.staffTexts.list(service.companyId, { from: `${since}T00:00:00.000Z` });
      if (!texts.length) {
        throw new ServiceError(
          "not_found",
          "No staff availability texts have been received yet. Staff can text the assistant (e.g. \"I can't work Saturday\"), " +
            "or make the schedule without them.",
        );
      }
      const messages = texts.map((t) => ({ speaker: t.speaker, text: t.text, sentAt: localWallClock(t.sentAt, timezone) }));
      const result = await deps.intake.analyze(service, {
        mode: "group_thread",
        messages,
        weekStart,
        periodEnd,
        actorName: ctx.actor.displayName,
      });
      const generated = await deps.intake.generate(service, { intake: result, confirmedConstraintIds: [] });
      return {
        intake: { ...result, request: generated.request },
        schedule: generated.schedule,
        dropped: generated.dropped,
        staffTexts: { count: texts.length, since },
      };
    },
    formatForModel: (out) => summarizeIntake(out),
  });
}

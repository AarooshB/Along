import type { ScheduleRequest } from "../contracts";
import type { ToolContext } from "../harness/types";
import type { IntakeService } from "../scheduling/intake/service";
import { dateInTimezone } from "../util/dates";
import { groundedScheduleIntent } from "../tools/schedulingIntent";

/** Prepare the manager's draft from the request text and profile clock. */
export function prepareManagerSchedule(
  intake: IntakeService, timezone: string, input: ScheduleRequest, ctx: ToolContext,
): Promise<ScheduleRequest> {
  return groundedScheduleIntent(intake, dateInTimezone(ctx.now, timezone), input, ctx);
}

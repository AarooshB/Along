import { z } from "zod";
import type { ScheduleRequest, ScheduleResult } from "../contracts";
import { ServiceError } from "../contracts/errors";
import { schedulePeriodSchema } from "../contracts/schemas";
import { defineTool } from "../harness/toolRegistry";
import {
  describeConstraint, intakeMessagesSchema, intakeTextSchema, type DroppedConstraint, type IntakeService,
} from "../scheduling/intake/service";
import { INLINE_CHAT_CHARS } from "../scheduling/intake/limits";
import type { IntakeResult } from "../scheduling/intake/types";
import { looksLikeThread, threadPreamble } from "../scheduling/intake/transcript";
import { serviceCtx } from "./common";
import { summarizeSchedule } from "./scheduleTool";

export const SCHEDULE_FROM_MESSAGES = "schedule_from_messages";

/** Direct (dashboard/integration) input. The model only sees the period fields. */
const directInputSchema = schedulePeriodSchema.extend({
  text: intakeTextSchema.optional().describe("Pasted message thread or a manager's request."),
  messages: intakeMessagesSchema.optional().describe("Structured messages {speaker,text,sentAt?}."),
  useModel: z.boolean().optional().describe("Set false to use only the deterministic rules."),
  confirmedConstraintIds: z.array(z.string().min(1).max(100)).max(500).optional()
    .describe("needs_confirmation constraint ids the manager approved."),
});

export interface ScheduleFromMessagesOutput {
  intake: IntakeResult;
  schedule: ScheduleResult;
  dropped: DroppedConstraint[];
}

export function createScheduleFromMessagesTool(intake: IntakeService) {
  return defineTool({
    name: SCHEDULE_FROM_MESSAGES,
    description:
      "Build a schedule draft from staff messages. Use when the user pastes or forwards texts from employees or a group chat " +
      "(several people saying when they can or cannot work). The pasted messages are read automatically; only pass " +
      "weekStart/periodEnd if the user names the period. For a normal request written by the manager, use generate_schedule.",
    inputSchema: directInputSchema,
    agentInputSchema: schedulePeriodSchema,
    allowedRoles: ["manager"],
    mutating: true,
    resultKind: "schedule_intake",
    examples: [
      {
        label: "Group chat thread",
        input: { text: "Sam: I can't work Saturday\nPriya: I'd prefer mornings Tuesday\nTheo: I can cover Sam's Saturday" },
      },
    ],
    execute: async (input, ctx): Promise<ScheduleFromMessagesOutput> => {
      const service = serviceCtx(ctx);
      const direct = input as z.infer<typeof directInputSchema>;
      const fromAgent = ctx.source === "agent";
      const text = fromAgent ? ctx.conversation?.userMessage : direct.text;
      const messages = fromAgent ? undefined : direct.messages;
      if (!text?.trim() && !messages?.length) {
        throw new ServiceError("invalid_input", "Paste the staff messages to read.");
      }
      // The model may only choose the period when the user named it; otherwise use the
      // default (next Monday–Sunday). Live qwen picked a Thursday-start week for "saturday".
      const period = fromAgent && !ctx.confirmedProposal
        ? groundedIntakePeriod(input, text ?? "")
        : { weekStart: input.weekStart, periodEnd: input.periodEnd };
      const result = await intake.analyze(service, {
        text: messages?.length ? undefined : text,
        messages,
        ...period,
        useModel: ctx.confirmedProposal ? false : fromAgent ? undefined : direct.useModel,
        actorName: ctx.actor.displayName,
        referenceTime: ctx.confirmedProposal ? ctx.proposalTime : undefined,
      });
      const generated = await intake.generate(service, {
        intake: result,
        confirmedConstraintIds: fromAgent ? [] : direct.confirmedConstraintIds,
      });
      return { intake: { ...result, request: generated.request }, schedule: generated.schedule, dropped: generated.dropped };
    },
    formatForModel: (out) => summarizeIntake(out),
  });
}

type IntakePeriod = Pick<ScheduleRequest, "weekStart" | "periodEnd">;

export function groundedIntakePeriod(input: IntakePeriod, text: string): IntakePeriod {
  const periodText = text.length > INLINE_CHAT_CHARS && looksLikeThread(text) ? threadPreamble(text) : text;
  return periodNamed(periodText, input.weekStart)
    ? { weekStart: input.weekStart, periodEnd: input.periodEnd }
    : {};
}

export function summarizeIntake(out: ScheduleFromMessagesOutput): string {
  const dropped = new Set(out.dropped.map((d) => d.id));
  const applied = out.intake.constraints.filter((c) => c.status === "apply" && !dropped.has(c.id));
  const rejected = out.intake.constraints.filter((c) => c.status === "rejected");
  return JSON.stringify({
    appliedCount: applied.length,
    applied: applied.slice(0, 8).map(describeConstraint),
    questionCount: out.intake.questions.length,
    questions: out.intake.questions.slice(0, 5).map((q) => q.text.slice(0, 240)),
    rejected: rejected.length,
    rejectedReasons: rejected.slice(0, 5).map((c) => `${c.evidence.slice(0, 120)}: ${c.reason ?? "not applied"}`),
    ...(out.intake.model.error ? { partialReview: "The model could not review all the messages." } : {}),
    schedule: JSON.parse(summarizeSchedule(out.schedule)),
  });
}

/**
 * Deterministic routing for a chat turn. A pasted multi-person staff thread must go through
 * the intake pipeline (speaker attribution, hedges, swaps, grounding), never through
 * generate_schedule, so generate_schedule is withheld from the model for that turn.
 * Live qwen3.5:4b chose generate_schedule for 12/12 pasted threads without this.
 */
export function focusScheduleTools({ text, allowedTools }: { text: string; allowedTools: string[] }): string[] | undefined {
  if (allowedTools.includes("schedule_from_messages") && looksLikeThread(text)) {
    return allowedTools.filter((tool) => tool !== "generate_schedule" && tool !== "schedule_from_staff_texts");
  }
  // "Make next week's schedule from the staff texts": the texts already in the store, not the
  // manager's own words, are the input, so only the staff-text tool can make that draft.
  if (allowedTools.includes("schedule_from_staff_texts") && asksForStaffTexts(text)) {
    return allowedTools.filter((tool) => tool !== "generate_schedule" && tool !== "schedule_from_messages");
  }
  return undefined;
}

const STAFF_SOURCE = /\b(texts?|texted|messages?|imessages?|requests?|time[- ]off|availabilit(?:y|ies))\b/i;
const STAFF_WHO = /\b(staff|team|employees?|everyone|everybody|people|they|their|crew|workers?)\b|\b(the|those|these|all)\s+(texts?|messages?|requests?)\b/i;

/** A manager asking for a schedule built from what staff texted in (not a pasted thread). */
export function asksForStaffTexts(text: string): boolean {
  return /\bschedul/i.test(text) && STAFF_SOURCE.test(text) && STAFF_WHO.test(text) && !looksLikeThread(text);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** True when the text names the period starting at `weekStart` (its day of month, with a month or ordinal). */
export function periodNamed(text: string, weekStart: string | undefined): boolean {
  if (!weekStart) return false;
  const [, month, day] = weekStart.split("-").map(Number);
  const t = text.toLowerCase();
  if (t.includes(weekStart)) return true;
  const d = String(day);
  const monthWord = MONTHS[month - 1];
  return new RegExp(`\\b${monthWord}[a-z]*\\.?\\s+${d}(st|nd|rd|th)?\\b`).test(t) ||
    new RegExp(`\\b${month}/${d}\\b`).test(t) ||
    new RegExp(`\\bweek of (the )?${d}(st|nd|rd|th)\\b`).test(t);
}

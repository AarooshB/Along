/**
 * The messages personal assistants exchange in a group chat. They are typed and validated:
 * assistants never send each other free text, and no model writes these lines. Each message is
 * rendered into one short line in the group, spoken by one person's assistant.
 */
import { z } from "zod";

export const availabilityAnswerSchema = z.enum(["yes", "no", "maybe"]);
export type AvailabilityAnswer = z.infer<typeof availabilityAnswerSchema>;

/** Public reasons only: why someone can't (a DM, time off, a personal note) is never shared. */
export const publicReasonSchema = z.enum(["free", "unsure", "already_working", "not_available", "over_hours", "not_qualified"]);
export type PublicReason = z.infer<typeof publicReasonSchema>;

export const coverageShiftSchema = z.strictObject({
  draftId: z.number().int(),
  shiftId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
  label: z.string().optional(),
});
export type CoverageShift = z.infer<typeof coverageShiftSchema>;

const person = z.strictObject({ employeeId: z.string().min(1), name: z.string().min(1) });

export const botMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("coverage_request"), requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("availability_answer"), person, answer: availabilityAnswerSchema, reason: publicReasonSchema }),
  z.strictObject({ kind: z.literal("others_unavailable"), count: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("confirm_request"), candidate: person, requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("person_confirmed"), candidate: person, requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("person_declined"), candidate: person }),
  z.strictObject({ kind: z.literal("approval_request"), manager: person.nullable(), candidate: person, requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("approved"), candidate: person, requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("rejected"), requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("no_cover"), requester: person, manager: person.nullable(), shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("withdrawn"), requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("no_shift"), requester: person, day: z.string().min(1) }),
  z.strictObject({ kind: z.literal("no_schedule") }),
  z.strictObject({ kind: z.literal("choose_shift"), shifts: z.array(coverageShiftSchema).min(2).max(9) }),
  z.strictObject({ kind: z.literal("choose_prompt"), options: z.array(z.string().min(1)).min(2).max(9) }),
  z.strictObject({ kind: z.literal("expired"), subject: z.string().min(1) }),
  z.strictObject({ kind: z.literal("bot_toggled"), person, enabled: z.boolean() }),
  z.strictObject({ kind: z.literal("already_asking"), requester: person, shift: coverageShiftSchema }),
  z.strictObject({ kind: z.literal("ask_day"), person }),
  /** The owner asked their own assistant something; the reply comes from the agent loop run as the owner. */
  z.strictObject({ kind: z.literal("owner_reply"), text: z.string().min(1).max(1500) }),
  z.strictObject({ kind: z.literal("day_status"), person, day: z.string().min(1), status: z.enum(["working", "free", "not_available", "maybe"]), hours: z.string().optional() }),
]);
export type BotMessage = z.infer<typeof botMessageSchema>;

/** One line an assistant posts in the group. */
export interface BotLine {
  /** `bot:<companyId>:<employeeId>`, or `bot:<companyId>:along` for the business assistant. */
  botId: string;
  /** Roster id of the person this assistant belongs to (absent for the business assistant). */
  ownerEmployeeId?: string;
  /** "Maya's assistant" */
  speaker: string;
  message: BotMessage;
  /** The full text sent to the group, speaker prefix included. */
  text: string;
}

export const botIdOf = (companyId: string, employeeId?: string) => `bot:${companyId}:${employeeId ?? "along"}`;
export const firstName = (name: string) => name.replace(/\s*\(.*\)\s*$/, "").trim().split(/\s+/)[0] || name;
export const speakerOf = (name: string) => `${firstName(name)}'s assistant`;

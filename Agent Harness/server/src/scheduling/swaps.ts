import { z } from "zod";
import type { SchedulingService, ServiceContext, ShiftSwapRequest } from "../contracts";
import { ServiceError } from "../contracts/errors";
import { dateSchema, timeSchema, weekdaySchema } from "../contracts/schemas";
import { WEEKDAYS } from "../util/dates";

/** Only the controlled explanations below and in the local planner may be texted back. */
export class SwapRefusal extends ServiceError {
  constructor(message: string) {
    super("invalid_input", message);
  }
}

// Match the leading greetings and requests routed here by isShiftSwap.
const COMMAND = /^(?:(?:hey|hi|please|pls|can you|could you|can u|would you)[ ,]+)*(?:swap|trade|switch) (?:(?:the )?shifts? (?:for|between) )?(.+)$/i;
const DAY = / (?:on )?(\d{4}-\d{2}-\d{2}|today|tomorrow|(?:(?:this|next) )?(?:mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?))(?: at ((?:[01]\d|2[0-3]):[0-5]\d))?$/i;
const NAME = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._’'-]{0,79}$/u;
const target = z.strictObject({
  employee: z.string().trim().regex(NAME),
  day: z.union([dateSchema, weekdaySchema, z.enum(["today", "tomorrow"]),
    z.string().regex(new RegExp(`^(?:this|next) (?:${WEEKDAYS.join("|")})$`))]),
  start: timeSchema.optional(),
});
export const shiftSwapSchema = z.tuple([target, target]) satisfies z.ZodType<ShiftSwapRequest>;

/** Accept one explicit pair. A single trailing day applies to both people. */
export function parseShiftSwap(raw: string): ShiftSwapRequest | undefined {
  if (/[\r\n]/.test(raw)) return;
  const text = raw.trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "");
  const sides = COMMAND.exec(text)?.[1].split(/ (?:and|with|&) /i);
  if (sides?.length !== 2) return;
  const [a, b] = sides.map((part) => {
    const match = DAY.exec(part);
    const employee = match ? part.slice(0, match.index) : part;
    const day = match?.[1].toLowerCase().replace(/[a-z]+$/, word =>
      WEEKDAYS.find(d => d.startsWith(word.slice(0, 3))) ?? word);
    return { employee, day, start: match?.[2] };
  });
  if (!NAME.test(a.employee) || !NAME.test(b.employee) || !b.day || (!a.day && b.start)) return;
  return [{ ...a, day: a.day ?? b.day }, { ...b, day: b.day }];
}

/** The staff gateway supplies a trusted manager DM and checks operator tool policy before calling. */
export async function handleShiftSwap({ scheduling, ctx, text }: {
  scheduling: SchedulingService;
  ctx: ServiceContext;
  text: string;
}): Promise<{ reply: string } | undefined> {
  const pair = parseShiftSwap(text);
  if (!pair) return undefined;
  if (ctx.actor.role !== "manager") return { reply: "Only a manager can change a schedule draft." };
  if (!scheduling.swapShifts) return { reply: "This scheduling connection doesn’t support verified swaps. I left the draft unchanged." };
  try {
    const result = await scheduling.swapShifts(ctx, pair);
    const saved = result.draftId != null && await scheduling.getDraft(ctx, result.draftId);
    if (!saved || saved.companyId !== ctx.companyId || saved.id !== result.draftId ||
        !saved.result.validation?.valid || !saved.result.validation.complete ||
        JSON.stringify(saved.result.assignments) !== JSON.stringify(result.assignments)) {
      return { reply: "I couldn’t verify the saved swap. Check the latest draft before trying again." };
    }
    return { reply: `Saved draft #${saved.id}. ${saved.result.message} Nothing was published.` };
  } catch (error) {
    if (error instanceof SwapRefusal) return { reply: `${error.message} No new draft saved.` };
    return { reply: "I couldn’t verify that swap. Check the latest draft before trying again." };
  }
}

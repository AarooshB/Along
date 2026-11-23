// Router output schema. PORTABLE: this file depends only on zod and is meant
// to be copied verbatim into the main Along app. Do not import project code here.
//
// Every field is required, and fields that may not apply are nullable (or empty
// arrays). This shape works with strict JSON-schema structured output on every
// provider (OpenAI strict mode rejects optional properties).
import { z } from "zod";

export const INTENTS = [
  "call_out",
  "time_off",
  "late",
  "availability",
  "question",
  "unknown",
] as const;
export const Intent = z.enum(INTENTS);
export type Intent = z.infer<typeof Intent>;

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const Weekday = z.enum(WEEKDAYS);
export type Weekday = z.infer<typeof Weekday>;

/** Local wall-clock time, 24h "HH:MM". */
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** Calendar date "YYYY-MM-DD" in the tenant timezone. */
const LocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** Absolute instant, ISO 8601 with offset, e.g. 2026-11-27T09:00:00-08:00. */
const IsoDateTime = z.string().datetime({ offset: true });

export const AvailabilityWindow = z.object({
  days: z.array(Weekday).describe("Weekdays this window applies to"),
  start: LocalTime.nullable().describe("Window start HH:MM, null = open start"),
  end: LocalTime.nullable().describe("Window end HH:MM, null = open end"),
  available: z.boolean().describe("true = can work this window, false = cannot"),
});
export type AvailabilityWindow = z.infer<typeof AvailabilityWindow>;

export const Entities = z.object({
  dates: z
    .array(LocalDate)
    .describe("Every calendar date the request covers, enumerated, YYYY-MM-DD"),
  start: IsoDateTime.nullable().describe(
    "Specific start/arrival time as absolute ISO datetime with offset",
  ),
  end: IsoDateTime.nullable().describe("Specific end time as absolute ISO datetime with offset"),
  minutes_late: z.number().int().nonnegative().nullable(),
  shift_ref: z
    .string()
    .nullable()
    .describe('Shift mentioned in the text, e.g. "morning", "close", "double"'),
  coworker: z
    .string()
    .nullable()
    .describe("Other person named (swap partner, or employee an owner refers to)"),
  availability: z.array(AvailabilityWindow).describe("Recurring weekly availability"),
  secondary_intents: z
    .array(Intent)
    .describe("Additional intents when one message asks for more than one thing"),
});
export type Entities = z.infer<typeof Entities>;

export const RouterOutput = z.object({
  intent: Intent,
  entities: Entities,
  confidence: z.number().min(0).max(1),
});
export type RouterOutput = z.infer<typeof RouterOutput>;

export const EMPTY_ENTITIES: Entities = {
  dates: [],
  start: null,
  end: null,
  minutes_late: null,
  shift_ref: null,
  coworker: null,
  availability: [],
  secondary_intents: [],
};

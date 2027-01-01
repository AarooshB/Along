import { z } from "zod";
import { companyProfileSchema } from "../contracts/schemas";
import { scheduleResultSchema } from "../contracts/schedulingSchemas";
import { RESEARCH_OUTCOMES } from "../external/types";
import { intakeResultSchema } from "../scheduling/intake/service";

const string = z.string();
const strings = z.array(string);
const dated = z.looseObject({ date: string, weekday: string });
const page = z.looseObject({ title: string, url: z.url() });
const topic = z.object({
  topic: string, status: z.enum(["found", "not_provided"]),
  matches: z.array(z.object({ kind: z.enum(["policy", "info", "hours", "location", "field"]), title: string, details: string })),
});
const intake = z.looseObject({
  intake: intakeResultSchema, schedule: scheduleResultSchema, dropped: z.array(z.object({ id: string, reason: string })),
});

/** Runtime validation for the original services that predate the registry output contract. */
export const serviceOutputs: Readonly<Record<string, z.ZodType>> = {
  get_company_profile: z.discriminatedUnion("status", [
    z.object({ status: z.literal("found"), profile: companyProfileSchema, missingFields: strings, topicLookup: topic.optional() }),
    z.object({ status: z.literal("not_found"), message: string }),
  ]),
  update_company_profile: z.object({ updatedFields: strings, profile: companyProfileSchema }),
  schedule_from_messages: intake,
  schedule_from_staff_texts: intake.extend({ staffTexts: z.object({ count: z.number(), since: string, omitted: z.number() }) }),
  search_memory: z.object({
    terms: strings,
    records: z.array(z.looseObject({ id: string, title: string, facts: z.array(z.looseObject({ text: string })) })),
    messages: z.array(z.looseObject({ text: string, at: string, where: string })),
  }),
  date_time: z.union([
    dated, z.object({ from: string, result: string, weekday: string }),
    z.looseObject({ from: string, to: string, days: z.number(), weeks: z.number() }),
    z.looseObject({ found: z.literal(true), target: string, days: z.number(), label: string }),
    z.object({ found: z.literal(false), note: string }),
  ]),
  web_search: z.looseObject({ query: string, provider: string, results: z.array(page.extend({ n: z.number(), snippet: string })) }),
  web_fetch: z.looseObject({ url: z.url(), finalUrl: z.url(), title: string, text: string, truncated: z.boolean(), warnings: strings }),
  research: z.object({
    question: string, outcome: z.enum(RESEARCH_OUTCOMES), queries: strings,
    sources: z.array(page.extend({ id: z.number(), site: string, read: z.boolean() })),
    findings: z.array(z.object({ sourceId: z.number(), text: string })), notes: strings,
    stats: z.object({ searches: z.number(), pagesFetched: z.number(), cacheHits: z.number(),
      chars: z.number(), durationMs: z.number(), externalCalls: z.number() }),
  }),
};

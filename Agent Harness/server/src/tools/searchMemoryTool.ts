/**
 * search_memory: read-only keyword search over long-term memory (records, then the raw transcript).
 * The agent cannot write memory; the consolidation job does (memory/consolidate.ts).
 * Results are filtered to what the asking actor may see.
 */
import { z } from "zod";
import { defineTool } from "../harness/toolRegistry";
import type { MemoryRecall } from "../memory/recall";

export const searchMemorySchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(2)
    .max(200)
    .describe("Keywords to look up: a person's name, a day, a topic (e.g. \"Priya Saturday\", \"dishwasher\"). Add when it was said if the user gives it (\"yesterday\", \"last week\")."),
});

export function createSearchMemoryTool(recall: MemoryRecall, timezoneOf: (companyId: string) => Promise<string>) {
  return defineTool({
    name: "search_memory",
    description:
      "Search what the team has said in earlier text conversations: remembered facts (availability, preferences, " +
      "decisions, broken equipment) and past messages. Use it when the user refers to something said before that is " +
      "not in the conversation above. Facts are dated; newer ones replace older ones.",
    inputSchema: searchMemorySchema,
    resultKind: "memory",
    examples: [{ label: "What did Priya say about Saturday?", input: { query: "Priya Saturday" } }],
    execute: async (input, ctx) =>
      recall.search(
        { companyId: ctx.actor.companyId, role: ctx.actor.role, employeeId: ctx.actor.employeeId, level: ctx.actor.level },
        input.query,
        { now: ctx.now, timezone: await timezoneOf(ctx.actor.companyId) },
      ),
    formatForModel: (out) =>
      JSON.stringify(
        out.records.length || out.messages.length
          ? { records: out.records, messages: out.messages.slice(0, 5) }
          : { found: false, note: "Nothing remembered about that. Say you don't know; do not guess." },
      ),
  });
}

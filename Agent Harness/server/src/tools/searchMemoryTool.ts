/**
 * search_memory: read-only keyword search over long-term memory (records, then the raw transcript).
 * The agent cannot write memory; the consolidation job does (memory/consolidate.ts).
 * Results are filtered to what the asking actor may see.
 */
import { z } from "zod";
import { defineTool } from "../harness/toolRegistry";
import type { MemoryRecall } from "../memory/recall";
import { historicalQuery } from "../memory/route";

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
    intent: (text) => !!historicalQuery(text),
    description:
      "Search what the team has said in earlier text conversations: remembered facts (availability, preferences, " +
      "decisions, broken equipment) and past messages. Use it when the user refers to something said before that is " +
      "not in the conversation above. Facts are dated; newer ones replace older ones.",
    inputSchema: searchMemorySchema,
    resultKind: "memory",
    examples: [{ label: "What did Priya say about Saturday?", input: { query: "Priya Saturday" } }],
    execute: async (input, ctx) =>
      recall.search(
        ctx.actor,
        input.query,
        { now: ctx.now, timezone: await timezoneOf(ctx.actor.companyId) },
      ),
    formatForModel: formatMemoryForModel,
  });
}

/**
 * Direct reads retain full search results. Model calls get a small, valid JSON document with
 * whole entries, including dates, speakers and correction statuses. Keep room for raw evidence
 * even when a common query matches dozens of facts about a single person.
 */
export function formatMemoryForModel(out: ReturnType<MemoryRecall["search"]>): string {
  if (!out.records.length && !out.messages.length) {
    return JSON.stringify({ found: false, note: "Nothing remembered about that. Say you don't know; do not guess." });
  }
  const records: Pick<typeof out.records[number], "title" | "facts">[] = [];
  const messages: typeof out.messages = [];
  const seen = new Set<string>();
  for (const record of out.records) {
    const facts: typeof record.facts = [];
    const next = { title: record.title, facts };
    for (const fact of record.facts.slice(0, 3)) {
      facts.push(fact);
      if (Buffer.byteLength(JSON.stringify([...records, next])) > (out.messages.length ? 1800 : 2900)) { facts.pop(); break; }
      seen.add(JSON.stringify([fact.speaker, fact.text]));
    }
    if (facts.length) records.push(next);
  }
  for (const message of out.messages) {
    if (seen.has(JSON.stringify([message.from, message.text]))) continue;
    messages.push(message);
    if (Buffer.byteLength(JSON.stringify({ records, messages })) > 3000) { messages.pop(); break; }
    if (messages.length >= 5) break;
  }
  return JSON.stringify({ records, messages });
}

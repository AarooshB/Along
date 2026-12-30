/** Asks the model for search words for remembered facts. Runs in the background job, never during a reply. */
import type { LLMClient } from "../harness/types";
import { z } from "zod";

const answer = z.object({ words: z.array(z.array(z.string().max(60)).max(12)) });

export function suggestAliases(llm: LLMClient): (facts: string[]) => Promise<string[][]> {
  return async (facts) => {
    const response = await llm.chat({
      messages: [
        { role: "system", content: "For each numbered note, list 5 to 8 other single words a coworker might search with to find it: synonyms, the broader category, " +
          "and everyday words for the same thing. No names, and no words already in the note. One list per note, in the same order." },
        { role: "user", content: facts.map((f, i) => `${i + 1}. ${f}`).join("\n") },
      ],
      format: {
        type: "object", required: ["words"],
        properties: { words: { type: "array", minItems: facts.length, maxItems: facts.length, items: { type: "array", maxItems: 8, items: { type: "string" } } } },
      },
      maxOutputTokens: 120 * facts.length,
    });
    return answer.parse(JSON.parse(response.content)).words;
  };
}

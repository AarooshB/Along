// --mock: fake models that exercise the full pipeline (AI SDK structured output,
// parsing, scoring, report) without any network call or spend. Results are synthetic.
import { MockLanguageModelV4 } from "ai/test";
import { createHash } from "node:crypto";
import type { DatasetRow } from "./dataset.js";
import { userMessage } from "./prompt.js";
import { INTENTS, type RouterOutput } from "./schema.js";
import type { ModelConfig } from "./config.js";
import type { Price } from "./pricing.js";
import { addDays } from "./time.js";

export const MOCK_MODELS: { cfg: ModelConfig; price: Price; errRate: number }[] = [
  { cfg: { id: "mock/careful", label: "Mock careful", mode: "schema", providerOptions: {} }, price: { prompt: 2e-7, completion: 1e-6, reasoning: 1e-6 }, errRate: 0.08 },
  { cfg: { id: "mock/sloppy", label: "Mock sloppy", mode: "schema", providerOptions: {} }, price: { prompt: 5e-8, completion: 2e-7, reasoning: 2e-7 }, errRate: 0.3 },
];

function rand(seed: string): number {
  return parseInt(createHash("md5").update(seed).digest("hex").slice(0, 8), 16) / 0xffffffff;
}

function fakeOutput(row: DatasetRow, modelId: string, errRate: number): string {
  const r = (k: string) => rand(`${modelId}:${row.id}:${k}`);
  if (r("json") < errRate / 6) return `Sure! The intent is ${row.expected_intent}.`;
  const out: RouterOutput = {
    intent: row.expected_intent,
    entities: structuredClone(row.expected_entities),
    confidence: 0.9,
  };
  if (r("intent") < errRate) {
    out.intent = INTENTS[Math.floor(r("pick") * INTENTS.length)] ?? "unknown";
    out.confidence = 0.4 + r("conf") * 0.55;
  }
  if (r("date") < errRate && out.entities.dates[0]) out.entities.dates[0] = addDays(out.entities.dates[0], 7);
  return JSON.stringify(out);
}

export function mockModel(modelId: string, errRate: number, rows: DatasetRow[]): MockLanguageModelV4 {
  const byPrompt = new Map(rows.map((row) => [userMessage(row), row]));
  return new MockLanguageModelV4({
    modelId,
    doGenerate: async (options) => {
      const user = options.prompt.find((m) => m.role === "user");
      const text = user && Array.isArray(user.content) ? user.content.map((p) => (p.type === "text" ? p.text : "")).join("") : "";
      const row = byPrompt.get(text);
      if (!row) throw new Error("mock: unknown prompt");
      await new Promise((res) => setTimeout(res, 40 + rand(`${modelId}:${row.id}:lat`) * 400));
      const body = fakeOutput(row, modelId, errRate);
      return {
        content: [{ type: "text", text: body }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1400, noCache: 1400, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: Math.ceil(body.length / 3.5), text: Math.ceil(body.length / 3.5), reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
}

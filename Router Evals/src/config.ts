import { readFileSync } from "node:fs";
import { z } from "zod";

const JsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(JsonValue), z.record(z.string(), JsonValue)]),
);

export const ModelConfig = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  /** Omit for models that reject temperature (e.g. some reasoning-capable models). */
  temperature: z.number().min(0).max(2).optional(),
  /** "schema" = provider-enforced JSON schema; "text" = prompt-only, parsed by us. */
  mode: z.enum(["schema", "text"]).default("schema"),
  /** Passed through as providerOptions.openrouter (e.g. reasoning settings). */
  providerOptions: z.record(z.string(), JsonValue).default({}),
});
export type ModelConfig = z.infer<typeof ModelConfig>;

export const ModelsFile = z.object({
  concurrency: z.number().int().positive().default(4),
  maxOutputTokens: z.number().int().positive().default(800),
  models: z.array(ModelConfig).min(1),
});
export type ModelsFile = z.infer<typeof ModelsFile>;

export function loadModels(path = "models.json"): ModelsFile {
  return ModelsFile.parse(JSON.parse(readFileSync(path, "utf8")));
}

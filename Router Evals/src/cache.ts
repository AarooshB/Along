// Disk cache of model responses keyed by everything that affects the output,
// so reruns never re-spend money. Only completed calls are cached (API errors are not).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const DIR = "cache/responses";

export const CachedCall = z.object({
  modelId: z.string(),
  rowId: z.string(),
  rawText: z.string(),
  /** Parsed + schema-valid output, or null if the model produced invalid JSON. */
  output: z.unknown().nullable(),
  parseError: z.string().nullable(),
  usage: z.object({ input: z.number(), output: z.number(), reasoning: z.number() }),
  latencyMs: z.number(),
  createdAt: z.string(),
});
export type CachedCall = z.infer<typeof CachedCall>;

export function cacheKey(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function pathFor(modelId: string, key: string): string {
  return join(DIR, modelId.replace(/[^a-zA-Z0-9._-]/g, "_"), `${key}.json`);
}

export function readCache(modelId: string, key: string): CachedCall | null {
  const p = pathFor(modelId, key);
  if (!existsSync(p)) return null;
  const parsed = CachedCall.safeParse(JSON.parse(readFileSync(p, "utf8")));
  return parsed.success ? parsed.data : null;
}

export function writeCache(modelId: string, key: string, value: CachedCall): void {
  const p = pathFor(modelId, key);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(value, null, 2));
}

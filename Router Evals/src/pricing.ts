// Live OpenRouter pricing (public endpoint, no key, no cost), cached on disk for 24h.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { z } from "zod";

const PRICING_CACHE = "cache/pricing.json";
const TTL_MS = 24 * 60 * 60 * 1000;

const PriceStr = z.union([z.string(), z.number()]).transform((v) => Number(v));
const ApiModel = z.object({
  id: z.string(),
  pricing: z.object({
    prompt: PriceStr,
    completion: PriceStr,
    internal_reasoning: PriceStr.optional(),
  }),
});

/** USD per token. */
export interface Price {
  prompt: number;
  completion: number;
  reasoning: number;
}
export type PriceTable = Record<string, Price>;

async function fetchTable(): Promise<PriceTable> {
  const res = await fetch("https://openrouter.ai/api/v1/models");
  if (!res.ok) throw new Error(`OpenRouter /models HTTP ${res.status}`);
  const body = z.object({ data: z.array(z.unknown()) }).parse(await res.json());
  const table: PriceTable = {};
  for (const raw of body.data) {
    const m = ApiModel.safeParse(raw);
    if (!m.success) continue;
    const p = m.data.pricing;
    table[m.data.id] = { prompt: p.prompt, completion: p.completion, reasoning: p.internal_reasoning ?? p.completion };
  }
  return table;
}

export async function getPricing(opts: { offline?: boolean } = {}): Promise<PriceTable> {
  const fresh = existsSync(PRICING_CACHE) && Date.now() - statSync(PRICING_CACHE).mtimeMs < TTL_MS;
  if (fresh || (opts.offline && existsSync(PRICING_CACHE))) {
    return z.record(z.string(), z.object({ prompt: z.number(), completion: z.number(), reasoning: z.number() }))
      .parse(JSON.parse(readFileSync(PRICING_CACHE, "utf8")));
  }
  if (opts.offline) throw new Error("No cached pricing and --offline set");
  const table = await fetchTable();
  mkdirSync("cache", { recursive: true });
  writeFileSync(PRICING_CACHE, JSON.stringify(table));
  return table;
}

export function costUsd(price: Price, u: { input: number; output: number; reasoning: number }): number {
  // OpenRouter bills reasoning as completion tokens; output already includes reasoning.
  const text = Math.max(0, u.output - u.reasoning);
  return u.input * price.prompt + text * price.completion + u.reasoning * price.reasoning;
}

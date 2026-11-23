import { z } from "zod";
import { RouterOutput } from "./schema.js";

export type ParseResult = { ok: true; value: RouterOutput } | { ok: false; error: string };

/** What the app would do with a raw completion: strip fences, take the outer object, validate. */
export function parseRouterOutput(raw: string): ParseResult {
  let s = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence?.[1] !== undefined) s = fence[1];
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first < 0 || last <= first) return { ok: false, error: "no JSON object found" };
  let json: unknown;
  try {
    json = JSON.parse(s.slice(first, last + 1));
  } catch (err) {
    return { ok: false, error: `JSON.parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = RouterOutput.safeParse(json);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: z.prettifyError(parsed.error) };
}

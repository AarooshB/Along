// One model call: structured output via the AI SDK, our own retry/backoff, timing.
import { APICallError, NoObjectGeneratedError, Output, generateText, type LanguageModel } from "ai";
import { RouterOutput } from "./schema.js";
import { parseRouterOutput } from "./parse.js";
import type { ModelConfig } from "./config.js";

export interface RawCall {
  rawText: string;
  output: RouterOutput | null;
  parseError: string | null;
  usage: { input: number; output: number; reasoning: number };
  latencyMs: number;
}

const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 45_000;

function isRetryable(err: unknown): { retry: boolean; afterMs?: number } {
  if (APICallError.isInstance(err)) {
    const status = err.statusCode ?? 0;
    const ra = err.responseHeaders?.["retry-after"];
    const afterMs = ra && !Number.isNaN(Number(ra)) ? Number(ra) * 1000 : undefined;
    const base = { retry: err.isRetryable || status === 429 || status >= 500 };
    return afterMs === undefined ? base : { ...base, afterMs };
  }
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError" || /fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(err.message))) {
    return { retry: true };
  }
  return { retry: false };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function once(model: LanguageModel, cfg: ModelConfig, system: string, prompt: string, maxOutputTokens: number): Promise<RawCall> {
  const common = {
    model,
    system,
    prompt,
    maxOutputTokens,
    maxRetries: 0,
    abortSignal: AbortSignal.timeout(TIMEOUT_MS),
    providerOptions: { openrouter: cfg.providerOptions as Record<string, never> },
    ...(cfg.temperature === undefined ? {} : { temperature: cfg.temperature }),
  };
  const t0 = performance.now();
  try {
    if (cfg.mode === "text") {
      const r = await generateText(common);
      const latencyMs = performance.now() - t0;
      const p = parseRouterOutput(r.text);
      return {
        rawText: r.text,
        output: p.ok ? p.value : null,
        parseError: p.ok ? null : p.error,
        usage: { input: r.usage.inputTokens ?? 0, output: r.usage.outputTokens ?? 0, reasoning: r.usage.outputTokenDetails.reasoningTokens ?? 0 },
        latencyMs,
      };
    }
    const r = await generateText({ ...common, output: Output.object({ schema: RouterOutput }) });
    return {
      rawText: r.text,
      output: r.output,
      parseError: null,
      usage: { input: r.usage.inputTokens ?? 0, output: r.usage.outputTokens ?? 0, reasoning: r.usage.outputTokenDetails.reasoningTokens ?? 0 },
      latencyMs: performance.now() - t0,
    };
  } catch (err) {
    if (!NoObjectGeneratedError.isInstance(err)) throw err;
    // The call completed and was billed, but the SDK could not parse/validate it.
    // Give it the same lenient parse the app would use; it still counts as invalid if that fails.
    const latencyMs = performance.now() - t0;
    const rawText = err.text ?? "";
    const p = parseRouterOutput(rawText);
    return {
      rawText,
      output: p.ok ? p.value : null,
      parseError: p.ok ? null : p.error,
      usage: { input: err.usage?.inputTokens ?? 0, output: err.usage?.outputTokens ?? 0, reasoning: err.usage?.outputTokenDetails.reasoningTokens ?? 0 },
      latencyMs,
    };
  }
}

/** Retries 429/5xx/network with exponential backoff + jitter (honours Retry-After). */
export async function callWithRetry(model: LanguageModel, cfg: ModelConfig, system: string, prompt: string, maxOutputTokens: number): Promise<RawCall> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return await once(model, cfg, system, prompt, maxOutputTokens);
    } catch (err) {
      lastErr = err;
      const { retry, afterMs } = isRetryable(err);
      if (!retry || attempt === MAX_ATTEMPTS - 1) break;
      const backoff = afterMs ?? Math.min(20_000, 1000 * 2 ** attempt) * (0.5 + Math.random());
      await sleep(backoff);
    }
  }
  throw lastErr;
}

export function describeError(err: unknown): string {
  if (APICallError.isInstance(err)) return `HTTP ${err.statusCode ?? "?"}: ${err.message}`.slice(0, 300);
  return (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 300);
}

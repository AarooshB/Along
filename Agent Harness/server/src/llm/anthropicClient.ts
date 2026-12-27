import Anthropic from "@anthropic-ai/sdk";
import { LLMError, type ChatMessage, type LLMClient, type LLMRequest, type LLMResponse, type ToolCall } from "../harness/types";

export type Effort = "low" | "medium" | "high";

export interface AnthropicClientOptions {
  apiKey: string;
  model: string;
  effort?: Effort;
  /** Off by default: slower, and code already checks what the model picks. */
  think?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

/** Claude Haiku 5.5, USD per million tokens, for prompts up to 100K tokens (ours are capped far below that). */
const PRICE = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };

interface Usage { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }
export function costUsd(u: Usage): number {
  return (u.input_tokens * PRICE.input + u.output_tokens * PRICE.output +
    (u.cache_read_input_tokens ?? 0) * PRICE.cacheRead + (u.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite) / 1e6;
}

/** What this process has used so far. Scripts print it. */
export const spent = { calls: 0, input: 0, output: 0, cacheRead: 0, usd: 0 };

/** Claude through the Messages API, behind the same interface as the local model. */
export class AnthropicClient implements LLMClient {
  readonly name: string;
  private readonly client: Anthropic;

  constructor(private readonly opts: AnthropicClientOptions) {
    this.name = `anthropic:${opts.model}`;
    this.client = new Anthropic({
      apiKey: opts.apiKey, timeout: opts.timeoutMs ?? 30_000, maxRetries: opts.maxRetries ?? 1,
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
    });
  }

  async chat(request: LLMRequest): Promise<LLMResponse> {
    const { system, messages } = toAnthropic(request.messages);
    const offered = request.tools ?? [];
    // Earlier tool calls in the conversation need their tools declared, even when only text is wanted now.
    const past = offered.length ? [] : [...new Set(request.messages.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []).map((c) => c.name) : [])))];
    const tools: Anthropic.Tool[] = offered.length
      ? offered.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool.InputSchema }))
      : past.map((name) => ({ name, description: "Used earlier in this conversation.", input_schema: { type: "object" } }));
    const started = Date.now();
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create({
        model: this.opts.model,
        // Thinking counts towards the limit, so it gets its own room.
        max_tokens: (request.maxOutputTokens ?? 2000) + (this.opts.think ? 4000 : 0),
        thinking: this.opts.think ? { type: "adaptive" } : { type: "disabled" },
        output_config: {
          effort: this.opts.effort ?? "low",
          ...(request.format ? { format: { type: "json_schema" as const, schema: toStrictSchema(request.format) as Record<string, unknown> } } : {}),
        },
        ...(system ? { system: [{ type: "text" as const, text: system, cache_control: { type: "ephemeral" as const } }] } : {}),
        ...(tools.length ? { tools } : {}),
        ...(past.length ? { tool_choice: { type: "none" as const } } : {}),
        messages,
      }, { signal: request.signal });
    } catch (err) {
      throw asLLMError(err);
    }
    const usd = costUsd(res.usage);
    spent.calls++; spent.usd += usd; spent.output += res.usage.output_tokens;
    spent.input += res.usage.input_tokens + (res.usage.cache_creation_input_tokens ?? 0);
    spent.cacheRead += res.usage.cache_read_input_tokens ?? 0;
    if (res.stop_reason === "refusal") throw new LLMError("Claude declined this request.", false);

    const content = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    // A call cut off by the length limit can be incomplete, so it never runs.
    const toolCalls: ToolCall[] = res.stop_reason === "tool_use"
      ? res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, arguments: b.input }] : [])) : [];
    return {
      content, toolCalls,
      meta: {
        model: res.model, provider: "anthropic", stopReason: res.stop_reason, providerCalls: 1,
        promptTokens: res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0),
        cachedTokens: res.usage.cache_read_input_tokens ?? 0, outputTokens: res.usage.output_tokens, costUsd: usd, durationMs: Date.now() - started,
      },
    };
  }
}

function asLLMError(err: unknown): LLMError {
  if (err instanceof Anthropic.AuthenticationError) return new LLMError("Claude rejected the API key. Check ANTHROPIC_API_KEY.", false);
  if (err instanceof Anthropic.RateLimitError) return new LLMError("Claude rate limit reached.", true);
  if (err instanceof Anthropic.APIUserAbortError) return new LLMError("The Claude request was cancelled.", false);
  if (err instanceof Anthropic.APIConnectionError) return new LLMError("Could not reach Claude. Check the internet connection.", true);
  if (err instanceof Anthropic.APIError) return new LLMError(`Claude returned ${err.status}: ${err.message}`, (err.status ?? 500) >= 500);
  return new LLMError(`Claude request failed: ${err instanceof Error ? err.name : "error"}`, false);
}

/**
 * The harness keeps one flat list with system notes anywhere in it. The API wants leading system text apart,
 * every tool call answered in the next message, and ids unique across the conversation.
 */
export function toAnthropic(input: ChatMessage[]): { system: string; messages: Anthropic.MessageParam[] } {
  let i = 0;
  const lead: string[] = [];
  while (input[i]?.role === "system") lead.push(input[i++].content);
  const messages: Anthropic.MessageParam[] = [];
  let ids = 0;
  for (; i < input.length; i++) {
    const m = input[i];
    if (m.role === "assistant") {
      const calls = m.toolCalls ?? [];
      if (!calls.length) { if (m.content.trim()) messages.push({ role: "assistant", content: m.content }); continue; }
      const results: Extract<ChatMessage, { role: "tool" }>[] = [];
      for (let next = input[i + 1]; next?.role === "tool"; next = input[i + 1]) { results.push(next); i++; }
      const numbered = calls.map((call) => ({ call, id: `call_${++ids}` }));
      messages.push({ role: "assistant", content: [
        ...(m.content.trim() ? [{ type: "text" as const, text: m.content }] : []),
        ...numbered.map(({ call, id }) => ({ type: "tool_use" as const, id, name: call.name, input: isObject(call.arguments) ? call.arguments : {} })),
      ] });
      messages.push({ role: "user", content: numbered.map(({ call, id }) => {
        const at = results.findIndex((r) => r.toolCallId === call.id);
        const found = at >= 0 ? results.splice(at, 1)[0].content : "No result.";
        return { type: "tool_result" as const, tool_use_id: id, content: found };
      }) });
    } else if (m.role === "tool") {
      messages.push({ role: "user", content: `Result of ${m.toolName}: ${m.content}` });
    } else if (m.role === "system") {
      // Allowed only right after a user turn and before nothing or an assistant turn.
      const next = input[i + 1];
      if (next && next.role !== "assistant") { messages.push({ role: "user", content: `Note from the app: ${m.content}` }); continue; }
      if (messages.at(-1)?.role !== "user") messages.push({ role: "user", content: "Go on." });
      messages.push({ role: "system", content: m.content });
    } else messages.push({ role: "user", content: m.content || " " });
  }
  return { system: lead.join("\n\n"), messages };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const UNSUPPORTED = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems", "uniqueItems", "pattern", "$schema", "default"]);

/** Structured output needs closed objects and rejects size limits; callers check those themselves. */
export function toStrictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toStrictSchema);
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED.has(key) || (key === "minItems" && Number(value) > 1)) continue;
    out[key] = key === "properties" && isObject(value)
      ? Object.fromEntries(Object.entries(value).map(([name, s]) => [name, toStrictSchema(s)]))
      : key === "enum" || key === "required" ? value : toStrictSchema(value);
  }
  if (schema.type === "object") out.additionalProperties = false;
  return out;
}

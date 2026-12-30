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

interface Usage { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }
const totalInput = (u: Usage) => u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
const baseModel = (name: string) => name.replace(/-\d{8}$/, "");

/**
 * Standard global API rates in USD per million tokens, 5-minute cache writes.
 * https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-29).
 * Use the actual response model, never the default rate for an unknown model.
 */
export function costUsd(u: Usage): number;
export function costUsd(u: Usage, model: string): number | undefined;
export function costUsd(u: Usage, model = "claude-haiku-5-5"): number | undefined {
  const cost = (input: number, output: number, read: number, write: number) =>
    (u.input_tokens * input + u.output_tokens * output + (u.cache_read_input_tokens ?? 0) * read +
      (u.cache_creation_input_tokens ?? 0) * write) / 1e6;
  switch (baseModel(model)) {
    case "claude-haiku-5-5": return totalInput(u) > 100_000 ? cost(.5, 2.5, .05, .625) : cost(.1, .5, .01, .125);
    case "claude-haiku-4-5": return cost(1, 5, .1, 1.25);
    case "claude-sonnet-5-6":
    case "claude-sonnet-5-5": return cost(2, 10, .1, 2.5);
    case "claude-sonnet-5": return cost(2, 10, .2, 2.5);
    case "claude-sonnet-4-6":
    case "claude-sonnet-4-5": return cost(3, 15, .3, 3.75);
    case "claude-opus-5-6":
    case "claude-opus-5-5": return cost(4, 20, .2, 5);
  }
}

/** What this process has used so far. Scripts print it. */
export const spent = { calls: 0, input: 0, output: 0, cacheRead: 0, usd: 0, unpriced: 0 };

export function spendSummary() {
  const tokens = `${spent.input} in, ${spent.cacheRead} cached, ${spent.output} out`;
  const cost = spent.unpriced ? `cost unavailable for ${spent.unpriced} calls` : `estimated $${spent.usd.toFixed(5)}`;
  return `${spent.calls} Claude calls (${tokens}), ${cost}`;
}

/** Claude through the Messages API, behind the same interface as the local model. */
export class AnthropicClient implements LLMClient {
  readonly name: string;
  private readonly client: Anthropic;
  // Signed continuations are only needed for this turn. Never persist them
  // in traces, the session store, the long-term transcript, or the tool inputs.
  private readonly continuations = new WeakMap<object, Map<string, Anthropic.ContentBlock[]>>();

  constructor(private readonly opts: AnthropicClientOptions) {
    this.name = `anthropic:${opts.model}`;
    this.client = new Anthropic({
      // AgentHarness owns bounded retries. Retrying at both layers multiplied
      // a single busy provider call into four requests.
      apiKey: opts.apiKey, timeout: opts.timeoutMs ?? 30_000, maxRetries: opts.maxRetries ?? 0,
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
    });
  }

  async chat(request: LLMRequest): Promise<LLMResponse> {
    const previous = request.continuationKey ? this.continuations.get(request.continuationKey) : undefined;
    const model = baseModel(this.opts.model);
    // Older models reject role:system inside messages, including the final-answer
    // nudge used when a tool limit is hit. Leave the stable cache prefix intact.
    // https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
    const inlineSystem = /^claude-(?:(?:haiku|sonnet)-5-[56]|opus-(?:4-8|5(?:-[56])?)|(?:fable|mythos)-5(?:-[12])?)$/.test(model);
    const { system, messages } = toAnthropic(request.messages, previous, inlineSystem);
    const offered = request.tools ?? [];
    // Earlier tool calls in the conversation need their tools declared, even when only text is wanted now.
    const past = offered.length ? [] : [...new Set(request.messages.flatMap((m) => (m.role === "assistant" ? (m.toolCalls ?? []).map((c) => c.name) : [])))];
    const tools: Anthropic.Tool[] = offered.length
      ? offered.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool.InputSchema }))
      : past.map((name) => ({ name, description: "Used earlier in this conversation.", input_schema: { type: "object" } }));
    const started = Date.now();
    // https://platform.claude.com/docs/en/build-with-claude/effort
    // New Sonnet and Opus models reject disabled thinking at every effort.
    const legacy = /^claude-(?:haiku|sonnet)-4-5$/.test(model);
    const think = this.opts.think || /^claude-(?:(?:sonnet|opus)-5-[56]|(?:fable|mythos)-5(?:-\d+)?)$/.test(model);
    const thinking: Anthropic.ThinkingConfigParam = !think ? { type: "disabled" }
      : legacy ? { type: "enabled", budget_tokens: 4000 } : { type: "adaptive" };
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create({
        model: this.opts.model,
        // Thinking counts towards the limit, so it gets its own room.
        max_tokens: (request.maxOutputTokens ?? 2000) + (think ? 4000 : 0),
        thinking,
        ...(!legacy || request.format ? { output_config: {
          ...(!legacy ? { effort: this.opts.effort ?? "low" } : {}),
          ...(request.format ? { format: { type: "json_schema" as const, schema: toStrictSchema(request.format) as Record<string, unknown> } } : {}),
        } } : {}),
        ...(system ? { system: systemBlocks(request, system) } : {}),
        ...(tools.length ? { tools } : {}),
        ...(past.length ? { tool_choice: { type: "none" as const } } : {}),
        messages,
      }, { signal: request.signal });
    } catch (err) {
      throw asLLMError(err);
    }
    if (!Array.isArray(res?.content) || typeof res.model !== "string" || !Number.isFinite(res.usage?.input_tokens) || !Number.isFinite(res.usage?.output_tokens))
      throw new LLMError("Claude returned a malformed response.", false);
    const usd = costUsd(res.usage, res.model);
    spent.calls++; spent.output += res.usage.output_tokens;
    if (usd === undefined) spent.unpriced++;
    else spent.usd += usd;
    spent.input += res.usage.input_tokens + (res.usage.cache_creation_input_tokens ?? 0);
    spent.cacheRead += res.usage.cache_read_input_tokens ?? 0;
    if (res.stop_reason === "refusal") throw new LLMError("Claude declined this request.", false);

    const truncated = res.stop_reason === "max_tokens" || res.stop_reason === "model_context_window_exceeded";
    const content = truncated ? "I hit a response limit before finishing. Please try a shorter request."
      : res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
    // A call cut off by the length limit can be incomplete, so it never runs.
    const toolCalls: ToolCall[] = res.stop_reason === "tool_use"
      ? res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, arguments: b.input }] : [])) : [];
    if (res.stop_reason === "tool_use" && (!toolCalls.length || new Set(toolCalls.map((c) => c.id)).size !== toolCalls.length ||
        toolCalls.some((c) => typeof c.id !== "string" || !c.id || typeof c.name !== "string" || !c.name || !isObject(c.arguments)))) {
      throw new LLMError("Claude returned a malformed tool call batch.", false);
    }
    if (toolCalls.length && request.continuationKey && res.content.some((b) => b.type === "thinking" || b.type === "redacted_thinking")) {
      const state = previous ?? new Map<string, Anthropic.ContentBlock[]>();
      state.set(toolCalls[0].id, res.content);
      this.continuations.set(request.continuationKey, state);
    }
    return {
      content, toolCalls, ...(truncated ? { incomplete: true as const } : {}),
      meta: {
        model: res.model, provider: "anthropic", stopReason: res.stop_reason, providerCalls: 1,
        promptTokens: totalInput(res.usage), cachedTokens: res.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: res.usage.cache_creation_input_tokens ?? 0, outputTokens: res.usage.output_tokens,
        ...(usd !== undefined ? { costUsd: usd } : {}), durationMs: Date.now() - started,
      },
    };
  }
}

/** Only the stable, leading system text gets a breakpoint. Keep the clock,
 * per-turn memory and folded conversation history outside that prefix. */
function systemBlocks(request: LLMRequest, system: string): Anthropic.TextBlockParam[] {
  const first = request.messages[0]?.role === "system" ? request.messages[0].content : "";
  const split = request.cacheableSystemChars ?? first.length;
  if (split <= 0 || split > first.length) return [{ type: "text", text: system }];
  const blocks: Anthropic.TextBlockParam[] = [{ type: "text", text: system.slice(0, split), cache_control: { type: "ephemeral" } }];
  const rest = system.slice(split);
  if (rest.trim()) blocks.push({ type: "text", text: rest });
  return blocks;
}

function asLLMError(err: unknown): LLMError {
  if (err instanceof Anthropic.AuthenticationError) return new LLMError("Claude rejected the API key. Check ANTHROPIC_API_KEY.", false);
  if (err instanceof Anthropic.APIUserAbortError) return new LLMError("The Claude request was cancelled.", false);
  if (err instanceof Anthropic.APIConnectionTimeoutError) return new LLMError("The Claude request timed out.", false);
  if (err instanceof Anthropic.APIConnectionError) return new LLMError("Could not reach Claude. Check the internet connection.", true);
  if (err instanceof Anthropic.APIError) {
    const after = err.headers?.get("retry-after");
    const limited = err.status === 429;
    // A spend-cap 429 has no Retry-After. Never hammer the provider on one.
    const wait = after ? Math.ceil(Number(after) * 1000) : limited ? Infinity : 250;
    return new LLMError(limited ? "Claude rate limit reached." : `Claude returned HTTP ${err.status}.`,
      limited || (err.status ?? 500) >= 500, wait >= 0 ? wait : Infinity);
  }
  return new LLMError(`Claude request failed: ${err instanceof Error ? err.name : "error"}`, false);
}

/**
 * The harness keeps one flat list with system notes anywhere in it. The API wants leading system text apart,
 * every tool call answered in the next message, and ids unique across the conversation.
 */
export function toAnthropic(input: ChatMessage[], previous?: ReadonlyMap<string, Anthropic.ContentBlock[]>, inlineSystem = true): { system: string; messages: Anthropic.MessageParam[] } {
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
      // When Claude thought before a tool call, return the assistant blocks
      // whole, in order, with their original ids and matching results.
      // https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use
      const signed = previous?.get(calls[0].id);
      const numbered = calls.map((call) => ({ call, id: signed ? call.id : `call_${++ids}` }));
      messages.push({ role: "assistant", content: signed ?? [
        ...(m.content.trim() ? [{ type: "text" as const, text: m.content }] : []),
        ...numbered.map(({ call, id }) => ({ type: "tool_use" as const, id, name: call.name, input: isObject(call.arguments) ? call.arguments : {} })),
      ] });
      // The harness can cap a batch before execution. A signed reply must
      // still pair every call, including those that were deliberately skipped.
      const pairs = signed
        ? signed.flatMap((b) => b.type === "tool_use" ? [{ original: b.id, id: b.id }] : [])
        : numbered.map(({ call, id }) => ({ original: call.id, id }));
      messages.push({ role: "user", content: pairs.map(({ original, id }) => {
        const at = results.findIndex((r) => r.toolCallId === original);
        if (at < 0) return { type: "tool_result" as const, tool_use_id: id, content: "No result.", is_error: true };
        return { type: "tool_result" as const, tool_use_id: id, content: results.splice(at, 1)[0].content };
      }) });
    } else if (m.role === "tool") {
      messages.push({ role: "user", content: `Result of ${m.toolName}: ${m.content}` });
    } else if (m.role === "system") {
      if (!inlineSystem) { lead.push(m.content); continue; }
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

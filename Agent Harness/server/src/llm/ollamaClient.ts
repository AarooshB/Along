import { LLMError, type ChatMessage, type LLMClient, type LLMRequest, type LLMResponse, type ToolCall } from "../harness/types";

export interface OllamaClientOptions {
  host: string;
  model: string;
  /** Qwen3.x "thinking" mode. Off by default: slower, and not needed for tool selection. */
  think?: boolean;
  temperature?: number;
  numCtx?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface OllamaToolCall {
  id?: string;
  function: { name: string; arguments: unknown };
}

interface OllamaChatResponse {
  model: string;
  done?: boolean;
  done_reason?: string;
  message: { role: string; content: string; thinking?: string; tool_calls?: OllamaToolCall[] };
  prompt_eval_count?: number;
  eval_count?: number;
  total_duration?: number;
}

/**
 * Minimal client for Ollama's /api/chat endpoint with native tool calling.
 * https://github.com/ollama/ollama/blob/main/docs/api.md#chat-request-with-tools
 */
export class OllamaClient implements LLMClient {
  readonly name: string;
  private readonly fetchImpl: typeof fetch;
  private sendThink: boolean;

  constructor(private readonly opts: OllamaClientOptions) {
    this.name = `ollama:${opts.model}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sendThink = true;
  }

  async chat(request: LLMRequest): Promise<LLMResponse> {
    const body: Record<string, unknown> = {
      model: this.opts.model,
      messages: request.messages.map(toOllamaMessage),
      stream: false,
      options: {
        temperature: this.opts.temperature ?? 0.2,
        num_ctx: this.opts.numCtx ?? 16384,
        ...(request.maxOutputTokens ? { num_predict: request.maxOutputTokens } : {}),
      },
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (request.format) body.format = request.format;
    if (this.sendThink) body.think = this.opts.think ?? false;

    let providerCalls = 1;
    let res = await this.post("/api/chat", body, request.signal);
    // Older Ollama builds / non-thinking models may reject the `think` field: retry once without it.
    if (res.status === 400 && this.sendThink) {
      const text = await res.text();
      if (/think/i.test(text)) {
        this.sendThink = false;
        delete body.think;
        providerCalls++;
        res = await this.post("/api/chat", body, request.signal);
      } else {
        throw new LLMError(`Ollama returned 400: ${text}`, false);
      }
    }
    // Ollama's tool-call parser sometimes rejects a malformed generation with a 500
    // ("XML syntax error ... <function>"). Re-sampling at a higher temperature usually
    // produces a well-formed call; an identical retry at low temperature repeats the error.
    if (res.status === 500) {
      const text = await res.text();
      if (/syntax error|parse|unexpected|invalid character|tool call/i.test(text)) {
        const options = body.options as Record<string, unknown>;
        options.temperature = Math.min(1, ((options.temperature as number) ?? 0.2) + 0.5);
        options.seed = Date.now() % 100000;
        providerCalls++;
        res = await this.post("/api/chat", body, request.signal);
        if (res.status === 500) {
          const again = await res.text();
          throw new LLMError(
            `The model produced a tool call that Ollama could not parse, twice (Ollama 500: ${again.slice(0, 160)}). ` +
              `Nothing was run for that step.`,
            true,
          );
        }
      } else {
        throw new LLMError(`Ollama returned 500: ${text}`, true);
      }
    }
    if (res.status === 404) {
      throw new LLMError(`Ollama model "${this.opts.model}" not found. Run: ollama pull ${this.opts.model}`, false);
    }
    if (!res.ok) {
      // 5xx (model crashed / overloaded) is worth one retry; other 4xx are not.
      throw new LLMError(`Ollama returned ${res.status}: ${await res.text()}`, res.status >= 500);
    }

    let data: OllamaChatResponse;
    try {
      data = (await res.json()) as OllamaChatResponse;
    } catch {
      throw new LLMError("Ollama returned a response that is not valid JSON", true);
    }
    if (!data?.message || typeof data.message.content !== "string") throw new LLMError("Ollama returned a malformed message.", true);
    if (data.done === false || data.done_reason === "length") {
      // Even a syntactically valid first call might be only part of a truncated batch.
      throw new LLMError("Ollama stopped before finishing this response. Please try a shorter request.", false);
    }
    const content = stripThinking(data.message.content);
    const native = data.message.tool_calls ?? [];
    if (!Array.isArray(native) || native.some((call) => !call || typeof call.function?.name !== "string" || !call.function.name.trim())) {
      throw new LLMError("Ollama returned a malformed tool call batch. Generate one named tool call.", true);
    }
    let toolCalls: ToolCall[] = native.map((call) => ({
      id: typeof call.id === "string" ? call.id : "", name: call.function.name, arguments: call.function.arguments ?? {},
    }));
    let finalContent = content;
    if (!toolCalls.length) {
      const parsed = parseInlineToolCalls(content);
      if (/<\/?tool_call>/i.test(parsed.rest)) throw new LLMError("Incomplete tool call. Generate a complete JSON call.", true);
      if (parsed.calls.length) {
        toolCalls = parsed.calls;
        finalContent = parsed.rest;
      } else if (request.tools?.length) {
        // A bare JSON call is accepted only when it names a tool offered on this request.
        const json = content.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i, "$1");
        if (json.startsWith("{") && json.endsWith("}")) {
          try {
            const call = JSON.parse(json);
            if (Object.hasOwn(call, "arguments") && request.tools.some((tool) => tool.name === call.name)) {
              toolCalls = [{ id: "", name: call.name, arguments: call.arguments }];
              finalContent = "";
            }
          } catch { /* A plain-text response can contain JSON examples. */ }
        }
      }
    }

    return {
      content: finalContent,
      toolCalls,
      meta: {
        model: data.model,
        providerCalls,
        promptTokens: data.prompt_eval_count,
        outputTokens: data.eval_count,
        totalDurationMs: data.total_duration ? Math.round(data.total_duration / 1e6) : undefined,
      },
    };
  }

  /** Checks the server is reachable and the model is pulled. */
  async health(): Promise<{ ok: boolean; host: string; model: string; message: string }> {
    const base = { host: this.opts.host, model: this.opts.model };
    try {
      const res = await this.fetchImpl(`${this.opts.host}/api/tags`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { ...base, ok: false, message: `Ollama returned ${res.status}` };
      const data = (await res.json()) as { models?: { name: string; model?: string }[] };
      const names = (data.models ?? []).flatMap((m) => [m.name, m.model ?? ""]);
      const wanted = this.opts.model.includes(":") ? this.opts.model : `${this.opts.model}:latest`;
      const found = names.includes(this.opts.model) || names.includes(wanted);
      return found
        ? { ...base, ok: true, message: "Ollama reachable, model available" }
        : { ...base, ok: false, message: `Model not pulled. Run: ollama pull ${this.opts.model}` };
    } catch {
      return { ...base, ok: false, message: `Cannot reach Ollama at ${this.opts.host}. Is it running?` };
    }
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 120_000);
    try {
      return await this.fetchImpl(`${this.opts.host}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      signal?.throwIfAborted();
      const reason = err instanceof Error ? err.message : String(err);
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || /timed? ?out|aborted/i.test(reason));
      // Timeouts are NOT retried: a second attempt would double an already long wait.
      if (timedOut) {
        throw new LLMError(
          `Ollama did not answer within ${Math.round((this.opts.timeoutMs ?? 120_000) / 1000)}s (model timeout).`,
          false,
        );
      }
      throw new LLMError(
        `Could not reach Ollama at ${this.opts.host} (${reason}). Start it with "ollama serve".`,
        true,
      );
    }
  }
}

function toOllamaMessage(m: ChatMessage): Record<string, unknown> {
  switch (m.role) {
    case "assistant":
      return {
        role: "assistant",
        content: m.content,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                function: { name: c.name, arguments: asObject(c.arguments) },
              })),
            }
          : {}),
      };
    case "tool":
      return { role: "tool", content: m.content, tool_name: m.toolName };
    default:
      return { role: m.role, content: m.content };
  }
}

function asObject(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      /* ignore */
    }
  }
  return {};
}

function stripThinking(content: string): string {
  return content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

export function parseInlineToolCalls(content: string): { calls: ToolCall[]; rest: string } {
  const calls: ToolCall[] = [];
  const rest = content.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (whole, json: string) => {
    try {
      const obj = JSON.parse(json);
      if (obj && typeof obj.name === "string") {
        calls.push({ id: "", name: obj.name, arguments: obj.arguments ?? obj.parameters ?? {} });
        return "";
      }
    } catch {
      /* not JSON, leave as text */
    }
    return whole;
  });
  return { calls, rest: rest.trim() };
}

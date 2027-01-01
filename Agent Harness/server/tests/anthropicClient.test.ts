import { describe, expect, it } from "vitest";
import { LLMError, type ChatMessage } from "../src/harness/types";
import { AnthropicClient, costUsd, toAnthropic, toStrictSchema } from "../src/llm/anthropicClient";
import { createLLM } from "../src/llm/createLLM";
import { config } from "../src/config";

const reply = (over: Record<string, unknown> = {}) => ({
  id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
  content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...over,
});
function client(response: unknown, status = 200) {
  const bodies: any[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(response), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { bodies, llm: new AnthropicClient({ apiKey: "test-key", model: "claude-haiku-5-5", maxRetries: 0, fetchImpl }) };
}
const user = (content: string): ChatMessage => ({ role: "user", content });
const tool = { name: "list_tickets", description: "List", parameters: { type: "object", properties: {} } };

describe("Anthropic client", () => {
  it("sends the system prompt on its own, no temperature, and reports tokens and cost", async () => {
    const { llm, bodies } = client(reply());
    const out = await llm.chat({ messages: [{ role: "system", content: "Be brief." }, user("hey")], maxOutputTokens: 500 });
    expect(out.content).toBe("hi");
    expect(out.toolCalls).toEqual([]);
    expect(out.meta).toMatchObject({ model: "claude-haiku-5-5", promptTokens: 1000, outputTokens: 100 });
    expect(out.meta!.costUsd).toBeCloseTo(0.00015, 8);
    expect(bodies[0]).toMatchObject({ model: "claude-haiku-5-5", max_tokens: 500, thinking: { type: "disabled" }, output_config: { effort: "low" }, messages: [{ role: "user" }] });
    expect(bodies[0].system[0].text).toBe("Be brief.");
    for (const banned of ["temperature", "top_p", "top_k", "fallbacks", "tools"]) expect(bodies[0]).not.toHaveProperty(banned);
  });

  it("returns tool calls only when the model stopped to use a tool", async () => {
    const content = [{ type: "text", text: "Checking" }, { type: "tool_use", id: "toolu_1", name: "list_tickets", input: { status: "open" } }];
    const ok = client(reply({ stop_reason: "tool_use", content }));
    expect((await ok.llm.chat({ messages: [user("tasks?")], tools: [tool] })).toolCalls).toEqual([{ id: "toolu_1", name: "list_tickets", arguments: { status: "open" } }]);
    expect(ok.bodies[0].tools[0]).toMatchObject({ name: "list_tickets", input_schema: { type: "object" } });
    const cut = client(reply({ stop_reason: "max_tokens", content }));
    expect((await cut.llm.chat({ messages: [user("tasks?")], tools: [tool] })).toolCalls).toEqual([]);
  });

  it("closes every object in an answer form and drops limits the API rejects", async () => {
    const format = { type: "object", properties: { acts: { type: "array", minItems: 1, maxItems: 4, items: { type: "object", properties: { a: { type: "string", maxLength: 5 } } } } } };
    expect(toStrictSchema(format)).toEqual({ type: "object", additionalProperties: false, properties: { acts: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false, properties: { a: { type: "string" } } } } } });
    // A field that happens to be called like a keyword is kept.
    expect(toStrictSchema({ type: "object", properties: { minimum: { type: "number", minimum: 3 } } })).toMatchObject({ properties: { minimum: { type: "number" } } });
    const { llm, bodies } = client(reply({ content: [{ type: "text", text: "{}" }] }));
    await llm.chat({ messages: [user("x")], format });
    expect(bodies[0].output_config.format.type).toBe("json_schema");
  });

  it("pairs calls with results, with unique ids, even when the history is uneven", () => {
    const { messages } = toAnthropic([
      { role: "system", content: "S" }, { role: "system", content: "Earlier: none" }, user("one"),
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "a", arguments: {} }, { id: "call_2", name: "b", arguments: "bad" }] },
      { role: "tool", content: "A", toolName: "a", toolCallId: "call_1" },
      { role: "assistant", content: "" }, user("two"),
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "a", arguments: {} }] },
      { role: "tool", content: "A2", toolName: "a", toolCallId: "call_1" },
      { role: "system", content: "Answer now." },
    ]);
    const blocks = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as any[];
    const calls = blocks.filter((b) => b.type === "tool_use").map((b) => b.id);
    expect(new Set(calls).size).toBe(3);
    expect(blocks.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id)).toEqual(calls);
    expect(messages.at(-1)).toEqual({ role: "system", content: "Answer now." });
  });

  it("declares past tools but forbids calling them when a plain answer is wanted", async () => {
    const { llm, bodies } = client(reply());
    await llm.chat({ tools: [], messages: [user("x"), { role: "assistant", content: "", toolCalls: [{ id: "1", name: "a", arguments: {} }] }, { role: "tool", content: "A", toolName: "a", toolCallId: "1" }] });
    expect(bodies[0].tool_choice).toEqual({ type: "none" });
    expect(bodies[0].tools.map((t: any) => t.name)).toEqual(["a"]);
  });

  it("maps failures without leaking the key: busy is retryable, a bad key or refusal is not", async () => {
    const error = (type: string) => ({ type: "error", error: { type, message: "nope" } });
    for (const [status, type, retryable] of [[529, "overloaded_error", true], [429, "rate_limit_error", true], [401, "authentication_error", false], [400, "invalid_request_error", false]] as const) {
      const err = await client(error(type), status).llm.chat({ messages: [user("x")] }).catch((e) => e);
      expect(err).toBeInstanceOf(LLMError);
      expect(err.retryable).toBe(retryable);
      expect(err.message).not.toContain("test-key");
    }
    const refused = await client(reply({ stop_reason: "refusal", content: [] })).llm.chat({ messages: [user("x")] }).catch((e) => e);
    expect(refused).toMatchObject({ retryable: false });
  });

  it("prices cached tokens separately", () => {
    expect(costUsd({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1e4, cache_creation_input_tokens: 1e4 })).toBeCloseTo(0.0001 + 0.00125, 8);
  });

  it("is chosen by LLM_PROVIDER, and needs a key", () => {
    const llm = { ...config.llm, provider: "anthropic", anthropic: { ...config.llm.anthropic, apiKey: "k" } };
    expect(createLLM({ ...config, llm }).name).toBe("anthropic:claude-haiku-5-5");
    expect(createLLM(config).name).toMatch(/^ollama:/);
    expect(() => createLLM({ ...config, llm: { ...llm, anthropic: { ...llm.anthropic, apiKey: undefined } } })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => createLLM({ ...config, llm: { ...llm, provider: "haiku" } })).toThrow(/LLM_PROVIDER/);
  });
});

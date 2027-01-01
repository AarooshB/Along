import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentHarness } from "../src/harness/agent";
import { defineTool, ToolRegistry } from "../src/harness/toolRegistry";
import { AnthropicClient, costUsd, spendSummary } from "../src/llm/anthropicClient";
import { OllamaClient } from "../src/llm/ollamaClient";
import { FIXED_NOW, testRuntime, USERS } from "./helpers";

const usage = { input_tokens: 200, output_tokens: 40, cache_creation_input_tokens: 600, cache_read_input_tokens: 1200 };
const haiku = "claude-haiku-5-5";
const response = (over = {}, model = haiku) => Response.json({
  model, id: "fixture", type: "message", role: "assistant", stop_reason: "end_turn", stop_sequence: null,
  content: [{ type: "text", text: "Okay." }], usage, ...over,
});

interface RequestBody {
  messages: { role: string; content: unknown }[];
  system?: { text: string; cache_control?: object }[];
  thinking?: { type: string };
  tools?: { name: string }[];
  output_config?: { effort?: string };
}
function provider(makeResponse: (n: number) => Response, model = haiku) {
  const requests: RequestBody[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return makeResponse(requests.length);
  }) as typeof fetch;
  return { requests, llm: new AnthropicClient({ model, apiKey: "local-fake-key", fetchImpl }) };
}

const input = { actor: { userId: "u", role: "employee", displayName: "Kai", companyId: "c" }, sessionId: "test", text: "Read it" };

describe("Provider wire format and costs", () => {
  it("keeps the same cache prefix across minute ticks, earlier notes and memory updates", async () => {
    const { llm, requests } = provider(() => response());
    let now = FIXED_NOW;
    const rt = testRuntime(llm, { clock: () => now, memoryAutoConsolidate: false, redactTraces: true });
    try {
      const actor = await rt.resolveActor(USERS.cafeEmployee);
      const sessionId = "imessage:dm";
      const turn = () => rt.harness.handleMessage({ actor, sessionId, text: "What is our company called?" });
      for (let i = 0; i < 10; i++) rt.harness.sessions.append({ ...actor, sessionId }, [
        { role: "user", content: `Old request ${i}` }, { role: "assistant", content: `Old reply ${i}` },
      ]);
      const first = await turn();
      now = new Date(now.getTime() + 60_000);
      rt.memory!.recordExchange({
        actor, conversationId: "dm", sentAt: now.toISOString(), text: "New van number", messageId: "direct",
        channel: "imessage", chatType: "dm",
      });
      await turn();
      const [a, b] = requests;
      expect(a.tools).toEqual(b.tools);
      expect(a.system?.[0]).toEqual(b.system?.[0]);
      expect(a.system?.[0].cache_control).toEqual({ type: "ephemeral" });
      expect(a.system?.[0].text).toContain("Harbor Lane");
      expect(a.system?.[0].text).not.toMatch(/Old request|New van|Current local time/);
      expect(a.system?.[1].text).not.toEqual(b.system?.[1].text);
      expect(b.system?.[1].text).toContain("New van number");
      expect(b.system?.[1].text).toContain("Old request 0");
      expect(b.system?.[1].cache_control).toBeUndefined();
      expect(first.usage).toMatchObject({ promptTokens: 2000, cachedTokens: 1200, cacheWriteTokens: 600, outputTokens: 40 });
      expect(first.usage?.costUsd).toBeCloseTo(costUsd(usage), 10);
      expect(JSON.stringify(first.trace)).not.toContain("Old request");
    } finally { rt.db.close(); }
  });

  it("returns the original signed blocks and matching IDs during a tool turn only", async () => {
    const model = "claude-sonnet-5-6";
    const content = [
      { type: "redacted_thinking", data: "opaque-provider-fixture" },
      { type: "tool_use", id: "toolu_original", name: "read_item", input: {} },
      { type: "tool_use", id: "toolu_skipped", name: "read_item", input: {} },
    ];
    const { llm, requests } = provider((n) => response(n === 1 ? { stop_reason: "tool_use", content } : {}, model), model);
    const registry = new ToolRegistry().register(defineTool({
      name: "read_item", description: "Read the item", inputSchema: z.object({}), execute: () => "Blue",
    }));
    const harness = new AgentHarness({ llm, registry, buildContext: "Read.", maxToolCallsPerRound: 1 });
    const result = await harness.handleMessage(input);
    expect(requests[0]).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "low" } });
    expect(requests[1].messages[1]).toEqual({ role: "assistant", content });
    expect(result.toolResults).toHaveLength(1);
    expect(requests[1].messages[2]).toMatchObject({ role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_original" },
      { type: "tool_result", tool_use_id: "toolu_skipped", is_error: true },
    ] });
    expect(result.usage?.costUsd).toBeCloseTo(2 * costUsd(usage, model)!, 10);
    expect(JSON.stringify(result)).not.toContain("opaque-provider-fixture");
    expect(JSON.stringify(harness.sessions.get({ ...input.actor, sessionId: input.sessionId }))).not.toContain("opaque-provider-fixture");
    await harness.handleMessage({ ...input, text: "And now?" });
    expect(JSON.stringify(requests[2])).not.toContain("opaque-provider-fixture");
  });

  it("uses the response model for estimates and applies the long-prompt tier including cache input", async () => {
    const tokens = { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 99_999 };
    expect(costUsd(tokens)).toBeCloseTo((.1 + 99_999 * .01) / 1e6, 12);
    expect(costUsd({ ...tokens, input_tokens: 2 })).toBeCloseTo((1 + 99_999 * .05) / 1e6, 12);
    expect(costUsd({ input_tokens: 1e6, output_tokens: 0 }, "claude-haiku-4-5-20251001")).toBe(1);
    expect(costUsd({ input_tokens: 1e6, output_tokens: 0 }, "claude-sonnet-5-6")).toBe(2);
    const { llm } = provider(() => response({}, "unknown-model"));
    const result = await llm.chat({ messages: [{ role: "user", content: "Hi" }] });
    expect(result.meta).not.toHaveProperty("costUsd");
    expect(spendSummary()).toContain("cost unavailable");
  });

  it("does not send effort to a legacy Haiku model", async () => {
    const model = "claude-haiku-4-5";
    const { llm, requests } = provider(() => response({}, model), model);
    await llm.chat({ messages: [{ role: "user", content: "Hi" }] });
    expect(requests[0].output_config).toBeUndefined();
  });
  it.each(["claude-haiku-4-5-20251001", "claude-sonnet-4-6", haiku])(
    "keeps a tool-limit instruction compatible with %s without caching it", async (model) => {
      const { llm, requests } = provider(() => response({}, model), model);
      await llm.chat({ messages: [
        { role: "system", content: "Stable instructions." }, { role: "user", content: "Do it" },
        { role: "assistant", content: "", toolCalls: [{ name: "lookup", id: "call", arguments: {} }] },
        { role: "tool", content: "Ready", toolName: "lookup", toolCallId: "call" },
        { role: "system", content: "Please finish the answer now." },
      ] });
      const [{ system, messages }] = requests;
      expect(system?.[0]).toMatchObject({ text: "Stable instructions.", cache_control: { type: "ephemeral" } });
      if (model === haiku) {
        expect(messages.at(-1)).toEqual({ role: "system", content: "Please finish the answer now." });
      } else {
        expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
        expect(system?.[1].text.trim()).toEqual("Please finish the answer now.");
        expect(system?.[1].cache_control).toBeUndefined();
      }
    },
  );
});

describe("Retries and truncated model output", () => {
  const busy = (status: number, after?: string) => Response.json({
    type: "error", error: { type: "busy", message: "sensitive request body" },
  }, { status, headers: after ? { "retry-after": after } : undefined });
  it("does a single harness retry on a transient error without multiplying it inside the SDK", async () => {
    const { llm, requests } = provider((n) => n === 1 ? busy(529, "0") : response());
    const harness = new AgentHarness({ llm, registry: new ToolRegistry(), buildContext: "Test." });
    const turn = await harness.handleMessage(input);
    expect(turn.failed).toBe(false);
    expect(turn.trace.filter((event) => event.type === "llm_retry")).toHaveLength(1);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(turn)).not.toContain("sensitive request body");
  });

  it.each([undefined, "60", "invalid"])("does not immediately repeat a 429 when Retry-After is %s", async (after) => {
    const { llm, requests } = provider(() => busy(429, after));
    const harness = new AgentHarness({ llm, registry: new ToolRegistry(), buildContext: "Test." });
    expect((await harness.handleMessage(input)).failed).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("rejects an unfinished Ollama response even when the first tool call parses", async () => {
    const fetchImpl = (async () => Response.json({
      done: true, done_reason: "length", message: { content: "Sent!", tool_calls: [{ function: { name: "send", arguments: {} } }] },
    })) as typeof fetch;
    const llm = new OllamaClient({ host: "http://offline.invalid", model: "fixture", fetchImpl });
    await expect(llm.chat({ messages: [{ role: "user", content: "Hello" }] })).rejects.toMatchObject({ retryable: false });
  });

  it.each(["max_tokens", "model_context_window_exceeded", "duplicate-id"])(
    "never runs an incomplete Claude batch or claims success on %s", async (reason) => {
      const content = [
        { type: "text", text: "Sent!" }, { type: "tool_use", id: "repeat", name: "send", input: {} },
        { type: "tool_use", id: "repeat", name: "send", input: {} },
      ];
      const { llm } = provider(() => response({ stop_reason: reason === "duplicate-id" ? "tool_use" : reason, content }));
      let changes = 0;
      const registry = new ToolRegistry().register(defineTool({
        name: "send", description: "Send", inputSchema: z.object({}), mutating: true, execute: () => ++changes,
      }));
      const result = await new AgentHarness({ llm, registry, buildContext: "Test." }).handleMessage(input);
      expect(result.failed).toBe(true);
      expect(result.reply).not.toContain("Sent!");
      expect(changes).toBe(0);
    });

  it("stops re-sampling a broken tool response after one retry and ignores inline calls on the plain-text fallback", async () => {
    let calls = 0, changes = 0;
    const fetchImpl = (async () => ++calls <= 2 ? new Response("tool call parse failed", { status: 500 })
      : Response.json({ message: { content: '<tool_call>{"name":"send","arguments":{}}</tool_call>' } })) as typeof fetch;
    const llm = new OllamaClient({ host: "http://offline.invalid", model: "fixture", fetchImpl });
    const registry = new ToolRegistry().register(defineTool({
      name: "send", description: "Send", inputSchema: z.object({}), mutating: true, execute: () => ++changes,
    }));
    await new AgentHarness({ llm, registry, buildContext: "Test." }).handleMessage(input);
    expect(calls).toBe(3);
    expect(changes).toBe(0);
  });
});

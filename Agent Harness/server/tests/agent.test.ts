import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentHarness } from "../src/harness/agent";
import { trimHistory } from "../src/harness/sessionStore";
import { defineTool, ToolRegistry } from "../src/harness/toolRegistry";
import type { ChatMessage, LLMRequest } from "../src/harness/types";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";

const ACTOR = { userId: "u1", companyId: "c1", role: "manager", displayName: "Test Manager" };
const ACTOR_KEY = { companyId: "c1", userId: "u1" };
const turn = (sessionId: string, text: string) => ({ sessionId, actor: ACTOR, text });

function setup(script: ConstructorParameters<typeof MockLLMClient>[0], maxIterations = 5) {
  const executed: string[] = [];
  const registry = new ToolRegistry()
    .register(
      defineTool({
        name: "get_weather",
        description: "Weather for a city",
        inputSchema: z.object({ city: z.string().min(1) }),
        execute: ({ city }) => {
          executed.push(`get_weather:${city}`);
          return { city, forecast: "sunny" };
        },
      }),
    )
    .register(
      defineTool({
        name: "save_note",
        description: "Save a note",
        inputSchema: z.object({ text: z.string() }),
        execute: ({ text }) => {
          executed.push(`save_note:${text}`);
          return { id: 7, text };
        },
      }),
    )
    .register(
      defineTool({
        name: "flaky",
        description: "Always throws",
        inputSchema: z.object({}),
        execute: () => {
          throw new Error("upstream timeout");
        },
      }),
    );
  const llm = new MockLLMClient(script);
  const harness = new AgentHarness({ llm, registry, buildContext: "SYSTEM", maxIterations, llmRetries: 0 });
  return { harness, llm, executed };
}

const lastToolMessage = (req: LLMRequest) =>
  [...req.messages].reverse().find((m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool")!;

describe("AgentHarness loop", () => {
  it("answers directly when the model calls no tools", async () => {
    const { harness, llm, executed } = setup([say("Hello!")]);
    const r = await harness.handleMessage(turn("s1", "hi"));
    expect(r.reply).toBe("Hello!");
    expect(r.iterations).toBe(1);
    expect(r.failed).toBe(false);
    expect(executed).toEqual([]);
    // System prompt + user message, with tool schemas attached.
    expect(llm.requests[0].messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(llm.requests[0].tools?.map((t) => t.name)).toEqual(["get_weather", "save_note", "flaky"]);
  });

  it("executes a tool, feeds the result back, and returns the model's final answer", async () => {
    const { harness, llm, executed } = setup([
      callTools(["get_weather", { city: "Oslo" }]),
      (req) => {
        const tool = lastToolMessage(req);
        expect(tool.toolName).toBe("get_weather");
        expect(JSON.parse(tool.content)).toEqual({ city: "Oslo", forecast: "sunny" });
        return say("It's sunny in Oslo.");
      },
    ]);
    const r = await harness.handleMessage(turn("s1", "Weather in Oslo?"));
    expect(r.reply).toBe("It's sunny in Oslo.");
    expect(executed).toEqual(["get_weather:Oslo"]);
    expect(llm.callCount).toBe(2);
    expect(r.trace.map((e) => e.type)).toEqual([
      "user_message",
      "context",
      "llm_request",
      "llm_response",
      "tool_call",
      "tool_result",
      "llm_request",
      "llm_response",
      "final_response",
    ]);
    expect(r.toolResults).toEqual([
      expect.objectContaining({ tool: "get_weather", ok: true, output: { city: "Oslo", forecast: "sunny" } }),
    ]);
  });

  it("supports multiple sequential tool calls across iterations", async () => {
    const { harness, executed } = setup([
      callTools(["get_weather", { city: "Rome" }]),
      callTools(["save_note", { text: "Rome is sunny" }]),
      say("Checked the weather and saved a note."),
    ]);
    const r = await harness.handleMessage(turn("s1", "Check Rome weather and note it"));
    expect(executed).toEqual(["get_weather:Rome", "save_note:Rome is sunny"]);
    expect(r.iterations).toBe(3);
    expect(r.toolResults.map((t) => t.tool)).toEqual(["get_weather", "save_note"]);
  });

  it("supports several tool calls in a single model response, run in order", async () => {
    const { harness, llm, executed } = setup([
      callTools(["get_weather", { city: "A" }], ["get_weather", { city: "B" }]),
      say("done"),
    ]);
    await harness.handleMessage(turn("s1", "two cities"));
    expect(executed).toEqual(["get_weather:A", "get_weather:B"]);
    const roles = llm.requests[1].messages.map((m) => m.role);
    expect(roles).toEqual(["system", "user", "assistant", "tool", "tool"]);
  });

  it("feeds validation errors back so the model can correct its arguments", async () => {
    const { harness, executed } = setup([
      callTools(["get_weather", { town: "Paris" }]), // wrong field name
      (req) => {
        const err = JSON.parse(lastToolMessage(req).content);
        expect(err.error).toBe("validation_error");
        expect(err.message).toContain("city");
        return callTools(["get_weather", { city: "Paris" }]);
      },
      say("Sunny in Paris."),
    ]);
    const r = await harness.handleMessage(turn("s1", "Paris weather"));
    expect(executed).toEqual(["get_weather:Paris"]);
    const errorEvent = r.trace.find((e) => e.type === "tool_error");
    expect(errorEvent).toMatchObject({ errorType: "validation_error", tool: "get_weather" });
    expect(r.reply).toBe("Sunny in Paris.");
  });

  it("handles an unknown tool requested by the model without crashing", async () => {
    const { harness } = setup([
      callTools(["launch_rockets", {}]),
      (req) => {
        expect(JSON.parse(lastToolMessage(req).content).error).toBe("unknown_tool");
        return say("I can't do that.");
      },
    ]);
    const r = await harness.handleMessage(turn("s1", "launch"));
    expect(r.failed).toBe(false);
    expect(r.trace.find((e) => e.type === "tool_error")).toMatchObject({ errorType: "unknown_tool" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, tool: "launch_rockets" });
  });

  it("handles a tool that throws during execution", async () => {
    const { harness } = setup([
      callTools(["flaky", {}]),
      (req) => {
        expect(lastToolMessage(req).content).toContain("upstream timeout");
        return say("The service is down, try later.");
      },
    ]);
    const r = await harness.handleMessage(turn("s1", "do it"));
    expect(r.trace.find((e) => e.type === "tool_error")).toMatchObject({ errorType: "execution_error" });
    expect(r.reply).toBe("The service is down, try later.");
  });

  it("stops after maxIterations rounds and forces a final answer without tools", async () => {
    const loop = Array.from({ length: 5 }, (_, i) => callTools(["get_weather", { city: `Loop ${i}` }]));
    const { harness, llm, executed } = setup([...loop, say("Giving up: partial answer.")]);
    const r = await harness.handleMessage(turn("s1", "loop forever"));
    expect(executed).toHaveLength(5);
    expect(llm.callCount).toBe(6);
    expect(llm.requests[5].tools).toEqual([]);
    expect(r.trace.some((e) => e.type === "max_iterations_reached")).toBe(true);
    expect(r.reply).toBe("Giving up: partial answer.");
  });

  it("does not re-run an identical read call and stops after repeated failed rounds", async () => {
    const loop = Array.from({ length: 5 }, () => callTools(["get_weather", { city: "Loop" }]));
    const { harness, llm, executed } = setup([...loop.slice(0, 3), say("Partial answer.")]);
    const r = await harness.handleMessage(turn("s1", "loop forever"));
    expect(executed).toEqual(["get_weather:Loop"]);
    // Round 1 runs, rounds 2-3 are duplicates (failed rounds) -> loop guard -> forced final answer.
    expect(llm.callCount).toBe(4);
    expect(llm.requests[3].tools).toEqual([]);
    expect(r.trace.filter((e) => e.type === "loop_guard").map((e) => (e as { reason: string }).reason))
      .toEqual(["duplicate call", "duplicate call", expect.stringMatching(/2 rounds in a row/)]);
    expect(r.reply).toBe("Partial answer.");
  });

  it("respects a custom iteration limit", async () => {
    const { harness, executed } = setup(
      [callTools(["get_weather", { city: "X" }]), callTools(["get_weather", { city: "Y" }]), say("ok")],
      1,
    );
    await harness.handleMessage(turn("s1", "go"));
    expect(executed).toEqual(["get_weather:X"]);
  });

  it("keeps short-term context across turns in the same session only", async () => {
    const { harness, llm } = setup([
      callTools(["save_note", { text: "buy milk" }]),
      say("Saved note 7."),
      say("Your note was 'buy milk'."),
      say("I don't know about any note."),
    ]);
    await harness.handleMessage(turn("s1", "note: buy milk"));
    await harness.handleMessage(turn("s1", "what was my note?"));
    const second = llm.requests[2].messages;
    expect(second.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
    expect(second.some((m) => m.role === "tool" && m.content.includes("buy milk"))).toBe(true);

    await harness.handleMessage(turn("s2", "what was my note?"));
    expect(llm.requests[3].messages.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("reports LLM failures clearly and does not persist the failed turn", async () => {
    const { harness, llm } = setup([
      () => {
        throw new Error("Could not reach Ollama");
      },
      say("Back online."),
    ]);
    const r = await harness.handleMessage(turn("s1", "hello?"));
    expect(r.failed).toBe(true);
    expect(r.reply).toContain("Could not reach Ollama");
    expect(r.trace.at(-1)).toMatchObject({ type: "error" });
    await harness.handleMessage(turn("s1", "hello again"));
    expect(llm.requests[1].messages.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("partitions history by company and user, not just session id", async () => {
    const { harness, llm } = setup([say("a"), say("b"), say("c")]);
    await harness.handleMessage(turn("s1", "company one secret"));
    await harness.handleMessage({ sessionId: "s1", actor: { ...ACTOR, companyId: "c2" }, text: "hi" });
    await harness.handleMessage({ sessionId: "s1", actor: { ...ACTOR, userId: "u2" }, text: "hi" });
    expect(llm.requests[1].messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(llm.requests[2].messages.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("resetSession clears context", async () => {
    const { harness, llm } = setup([say("a"), say("b")]);
    await harness.handleMessage(turn("s1", "one"));
    harness.resetSession({ ...ACTOR_KEY, sessionId: "s1" });
    await harness.handleMessage(turn("s1", "two"));
    expect(llm.requests[1].messages).toHaveLength(2);
  });
});

describe("trimHistory", () => {
  it("cuts at a user message so context never starts with an orphaned tool result", () => {
    const h: ChatMessage[] = [
      { role: "user", content: "1" },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "t", arguments: {} }] },
      { role: "tool", content: "{}", toolName: "t", toolCallId: "c" },
      { role: "assistant", content: "done" },
      { role: "user", content: "2" },
      { role: "assistant", content: "ok" },
    ];
    expect(trimHistory(h, 4).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(trimHistory(h, 10)).toHaveLength(6);
  });
});

describe("unparseable tool calls (live 2026-12-13)", () => {
  it("answers once without tools instead of failing the turn", async () => {
    const { LLMError } = await import("../src/harness/types");
    const { harness, llm } = setup([
      () => { throw new LLMError("The model produced a tool call that Ollama could not parse, twice (Ollama 500: XML syntax error).", true); },
      (req) => { expect(req.tools ?? []).toEqual([]); return say("It's about 24 weeks away."); },
    ]);
    const r = await harness.handleMessage(turn("parse", "how many weeks until june 1"));
    expect(r.reply).toBe("It's about 24 weeks away.");
    expect(llm.callCount).toBe(2);
  });
});

describe("long conversations (2026-12-13)", () => {
  it("keeps recent turns verbatim, masks old tool output and folds older turns into a note", async () => {
    const { shapeHistory, OMITTED_RESULT } = await import("../src/harness/contextBudget");
    const history: ChatMessage[] = [];
    for (let i = 1; i <= 12; i++) {
      history.push({ role: "user", content: `question ${i}` });
      history.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "get_weather", arguments: { city: "X" } }] });
      history.push({ role: "tool", toolCallId: `c${i}`, toolName: "get_weather", content: `{"forecast":"big result ${i}"}` });
      history.push({ role: "assistant", content: `answer ${i}` });
    }
    const { recent, earlier } = shapeHistory(history, { verbatimTurns: 8, toolTurns: 2 });
    expect(recent[0]).toEqual({ role: "user", content: "question 5" });
    const tools = recent.filter((m) => m.role === "tool").map((m) => m.content);
    expect(tools.slice(0, 6).every((c) => c === OMITTED_RESULT)).toBe(true);
    expect(tools.slice(6)).toEqual(['{"forecast":"big result 11"}', '{"forecast":"big result 12"}']);
    expect(earlier).toContain("you: question 1\nme: answer 1");
    expect(earlier).toContain("you: question 4\nme: answer 4");
    expect(earlier).not.toContain("question 5");
    expect(earlier).not.toContain("big result");
  });

  it("keeps how the conversation started when the note is full", async () => {
    const { shapeHistory } = await import("../src/harness/contextBudget");
    const history: ChatMessage[] = Array.from({ length: 80 }, (_, i) => [
      { role: "user" as const, content: `message number ${i} ${"x".repeat(100)}` },
      { role: "assistant" as const, content: `reply ${i}` },
    ]).flat();
    const { earlier } = shapeHistory(history, { earlierChars: 1500 });
    expect(earlier).toContain("message number 0 ");
    expect(earlier).toContain("message number 71 ");
    expect(earlier).toMatch(/turns left out/);
    expect(earlier!.length).toBeLessThanOrEqual(1600);
  });

  it("sends the folded note to the model as a second system message", async () => {
    const script = Array.from({ length: 11 }, (_, i) => say(`answer ${i}`));
    const { harness, llm } = setup(script);
    for (let i = 0; i < 11; i++) await harness.handleMessage(turn("long", `question ${i}`));
    const last = llm.requests.at(-1)!.messages;
    expect(last[1].role).toBe("system");
    expect(last[1].content).toContain("you: question 0\nme: answer 0");
    expect(last.filter((m) => m.role === "user").map((m) => m.content)[0]).toBe("question 2");
  });
});

describe("grounding window in long conversations (2026-12-13)", () => {
  it("tools only treat the last 20 user messages as what the user said", async () => {
    let seen: string[] = [];
    const registry = new ToolRegistry().register(defineTool({
      name: "save_note", description: "Save a note", inputSchema: z.object({ text: z.string() }),
      execute: ({ text }, ctx) => { seen = ctx.conversation?.priorUserMessages ?? []; return { text }; },
    }));
    const script = [...Array.from({ length: 30 }, (_, i) => say(`ok ${i}`)), callTools(["save_note", { text: "x" }]), say("Saved.")];
    const harness = new AgentHarness({ llm: new MockLLMClient(script), registry, buildContext: "SYSTEM", llmRetries: 0 });
    for (let i = 0; i < 30; i++) await harness.handleMessage(turn("ground", `message ${i}`));
    await harness.handleMessage(turn("ground", "save a note"));
    expect(seen).toHaveLength(20);
    expect(seen[0]).toBe("message 10");
  });
});

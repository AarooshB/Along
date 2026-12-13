import { describe, expect, it } from "vitest";
import { OllamaClient, parseInlineToolCalls } from "../src/llm/ollamaClient";

type Captured = { url: string; body: any };

function fakeFetch(responses: (Response | Error)[]) {
  const calls: Captured[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const next = responses.shift();
    if (!next) throw new Error("no more fake responses");
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const client = (fetchImpl: typeof fetch) =>
  new OllamaClient({ host: "http://ollama", model: "qwen3.5:4b", fetchImpl });

describe("OllamaClient (no real Ollama needed)", () => {
  it("sends tools in Ollama's format and parses native tool calls", async () => {
    const { impl, calls } = fakeFetch([
      json({
        model: "qwen3.5:4b",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "create_ticket", arguments: { title: "Order", assignee: "manager" } } }],
        },
        prompt_eval_count: 100,
        eval_count: 20,
      }),
    ]);
    const r = await client(impl).chat({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "list_tickets", arguments: '{"status":"open"}' }] },
        { role: "tool", content: "{}", toolName: "list_tickets", toolCallId: "c1" },
      ],
      tools: [{ name: "create_ticket", description: "d", parameters: { type: "object" } }],
    });

    expect(calls[0].url).toBe("http://ollama/api/chat");
    expect(calls[0].body).toMatchObject({
      model: "qwen3.5:4b",
      stream: false,
      think: false,
      tools: [{ type: "function", function: { name: "create_ticket", description: "d" } }],
    });
    // String arguments are converted to objects; tool messages carry tool_name.
    expect(calls[0].body.messages[2].tool_calls[0].function.arguments).toEqual({ status: "open" });
    expect(calls[0].body.messages[3]).toEqual({ role: "tool", content: "{}", tool_name: "list_tickets" });

    expect(r.toolCalls).toEqual([{ id: "", name: "create_ticket", arguments: { title: "Order", assignee: "manager" } }]);
    expect(r.meta).toMatchObject({ promptTokens: 100, outputTokens: 20 });
  });

  it("falls back to parsing <tool_call> text and strips <think> blocks", async () => {
    const { impl } = fakeFetch([
      json({
        model: "m",
        message: {
          role: "assistant",
          content: '<think>hmm</think><tool_call>{"name":"get_company_profile","arguments":{}}</tool_call>',
        },
      }),
    ]);
    const r = await client(impl).chat({ messages: [{ role: "user", content: "hours?" }] });
    expect(r.toolCalls).toEqual([{ id: "", name: "get_company_profile", arguments: {} }]);
    expect(r.content).toBe("");
    expect(parseInlineToolCalls("no calls here").calls).toEqual([]);
  });

  it("retries without `think` when Ollama rejects it", async () => {
    const { impl, calls } = fakeFetch([
      new Response('{"error":"model does not support thinking"}', { status: 400 }),
      json({ model: "m", message: { role: "assistant", content: "ok" } }),
    ]);
    const r = await client(impl).chat({ messages: [{ role: "user", content: "x" }] });
    expect(r.content).toBe("ok");
    expect(calls[0].body.think).toBe(false);
    expect(calls[1].body).not.toHaveProperty("think");
  });

  it("gives actionable errors for missing models and unreachable servers", async () => {
    const notFound = fakeFetch([new Response('{"error":"model not found"}', { status: 404 })]);
    await expect(client(notFound.impl).chat({ messages: [] })).rejects.toThrow(/ollama pull qwen3.5:4b/);
    const down = fakeFetch([new TypeError("fetch failed")]);
    await expect(client(down.impl).chat({ messages: [] })).rejects.toThrow(/Could not reach Ollama/);
  });

  it("health() checks that the model is pulled", async () => {
    const ok = fakeFetch([json({ models: [{ name: "qwen3.5:4b", model: "qwen3.5:4b" }] })]);
    expect((await client(ok.impl).health()).ok).toBe(true);
    const missing = fakeFetch([json({ models: [{ name: "llama3:8b" }] })]);
    expect(await client(missing.impl).health()).toMatchObject({ ok: false, message: expect.stringMatching(/ollama pull/) });
  });
});

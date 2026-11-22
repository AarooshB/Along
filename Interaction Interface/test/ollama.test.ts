import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { OllamaProvider } from "../src/ollama.ts";

test("requests a bounded local chat and returns the answer field", async () => {
  const provider = new OllamaProvider("qwen3.5:4b", async (url, options) => {
    assert.equal(url, "http://127.0.0.1:11434/api/chat");
    assert.equal(options?.method, "POST");
    const body = JSON.parse(String(options?.body));
    assert.equal(body.stream, false);
    assert.equal(body.think, false);
    assert.equal(body.options.num_predict, 160);
    assert.deepEqual(body.messages[1], { role: "user", content: "Hello" });
    return Response.json({ message: { content: " Hi! ", thinking: "private reasoning" } });
  });
  const result = await provider.generate([{ role: "user", content: "Hello" }], new AbortController().signal);
  assert.equal(result, "Hi!");
});

test("rejects a failed or empty Ollama response", async () => {
  const signal = new AbortController().signal;
  const failed = new OllamaProvider("missing", async () => new Response("private response", { status: 404 }));
  const empty = new OllamaProvider("blank", async () => Response.json({ message: { content: " " } }));
  await assert.rejects(failed.generate([], signal), { message: "Ollama rejected the chat request." });
  await assert.rejects(empty.generate([], signal), { message: "Ollama returned an empty response." });
});

test("aborts a stalled Ollama request at its deadline", async () => {
  const provider = new OllamaProvider("qwen3.5:4b", async (_url, options) => {
    await wait(10_000, undefined, { signal: options?.signal ?? undefined });
    throw new Error("Request exceeded the expected deadline");
  }, 20);
  await assert.rejects(provider.generate([], new AbortController().signal), { name: "AbortError" });
});

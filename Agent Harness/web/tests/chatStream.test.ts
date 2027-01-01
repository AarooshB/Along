import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatConnectionError, readChatStream } from "../src/chatStream";

const encode = new TextEncoder();
const turn = {
  turnId: "turn-1",
  sessionId: "web-f8b36d25",
  actor: { userId: "cafe-manager" },
  failed: false,
  reply: "Here’s the current schedule.",
  toolResults: [],
};
const accepted = { type: "progress", stage: "accepted", label: "Message received…" };
const result = { type: "result", result: turn };
const record = (value: unknown) => JSON.stringify(value) + "\n";

function fromChunks(...chunks: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

test("chat stream decodes multi-byte characters and records split across network chunks", async () => {
  const buffer = encode.encode(record(accepted) + record(result));
  const docs = Array.from(buffer, (byte) => new Uint8Array([byte]));
  const stages: unknown[] = [];
  const response = await readChatStream(fromChunks(...docs), (event) => stages.push(event));
  assert.deepEqual(stages, [accepted]);
  assert.deepEqual(response, turn);
});

test("progress without a terminal result requires reconnecting", async () => {
  await assert.rejects(
    readChatStream(fromChunks(encode.encode(record(accepted))), () => {}),
    ChatConnectionError,
  );
});

test("a completed failed turn is a result, while a stream error calls for reconnecting", async () => {
  const failed = { ...turn, failed: true, reply: "The model is unavailable." };
  const body = fromChunks(encode.encode(record({ type: "result", result: failed })));
  assert.deepEqual(await readChatStream(body, () => {}), failed);
  await assert.rejects(
    readChatStream(fromChunks(encode.encode(record({ type: "error", error: "The stream has ended." }))), () => {}),
    { name: "Error", message: "The stream has ended." },
  );
});

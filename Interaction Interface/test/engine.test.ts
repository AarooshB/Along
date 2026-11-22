import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { InteractionEngine } from "../src/engine.ts";
import type { IncomingMessage, SendResult } from "../src/messaging.ts";
import { OllamaProvider } from "../src/ollama.ts";
import { ConversationStore } from "../src/store.ts";

const TIMESTAMP = "2026-11-21T17:00:00.000Z";

function inbound(
  conversationId: string,
  messageId: string,
  text: string,
  onSend: (text: string) => void = () => {},
): IncomingMessage {
  return {
    message: { provider: "imessage", conversationId, messageId, senderId: conversationId, text, timestamp: TIMESTAMP, direction: "inbound" },
    async send(reply): Promise<SendResult> {
      onSend(reply);
      return {
        status: "accepted",
        message: {
          provider: "imessage", conversationId, messageId: `reply-${messageId}`, senderId: "assistant",
          text: reply, timestamp: TIMESTAMP, direction: "outbound",
        },
      };
    },
  };
}

test("passes ordered private conversation context to Ollama without overlapping turns in the same chat", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const releaseFirst = Promise.withResolvers<void>();
  const otherChatReplied = Promise.withResolvers<void>();
  const requests: Array<{ model: string; messages: Array<{ role: string; content: string }> }> = [];
  const request: typeof fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body)) as (typeof requests)[number];
    requests.push(body);
    const latest = body.messages.at(-1)?.content;
    if (latest === "Alice first") await releaseFirst.promise;
    return Response.json({ message: { content: `Reply to ${latest}` } });
  };
  const engine = new InteractionEngine(store, { mode: "ai", ai: new OllamaProvider("qwen3.5:4b", request) }, () => {});
  engine.receive(inbound("Alice", "1", "Alice first"));
  engine.receive(inbound("Alice", "2", "Alice second"));
  engine.receive(inbound("Bob", "1", "Bob first", () => otherChatReplied.resolve()));

  try {
    await otherChatReplied.promise;
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].messages.slice(1), [{ role: "user", content: "Bob first" }]);
  } finally {
    releaseFirst.resolve();
    await engine.drain();
  }
  assert.equal(requests[2].model, "qwen3.5:4b");
  assert.match(requests[2].messages[0].content, /Never claim to have performed an action/);
  assert.deepEqual(requests[2].messages.slice(1), [
    { role: "user", content: "Alice first" },
    { role: "assistant", content: "Reply to Alice first" },
    { role: "user", content: "Alice second" },
  ]);
});

test("retains sixteen message bodies and durable deduplication across a restart", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "along-history-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "test.sqlite");
  const firstStore = new ConversationStore(path);
  const firstEngine = new InteractionEngine(firstStore, { mode: "echo" }, () => {});
  try {
    for (let index = 0; index < 10; index++) {
      firstEngine.receive(inbound("Alice", `${index}`, `Turn ${index}`));
    }
    await firstEngine.drain();
  } finally {
    firstStore.close();
  }

  const store = new ConversationStore(path);
  t.after(() => store.close());
  const replies: string[] = [];
  const engine = new InteractionEngine(store, {
    mode: "ai",
    ai: { generate: async (history) => {
      assert.equal(history.length, 16);
      assert.deepEqual(history.at(-2), { role: "assistant", content: "Echo: Turn 9" });
      assert.deepEqual(history.at(-1), { role: "user", content: "After restart" });
      return "Context retained";
    } },
  }, () => {});
  const retained = engine.recentContext("imessage", "Alice");
  assert.equal(retained.length, 16);
  assert.equal(retained[0].text, "Turn 2");
  assert.equal(retained.at(-1)?.text, "Echo: Turn 9");
  const recordReply = (text: string) => replies.push(text);
  engine.receive(inbound("Alice", "0", "Duplicate whose text was pruned", recordReply));
  engine.receive(inbound("Alice", "after-restart", "After restart", recordReply));
  await engine.drain();
  assert.deepEqual(replies, ["Context retained"]);
  assert.equal(engine.recentContext("imessage", "Alice").length, 16);

  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const count = database.prepare("SELECT count(*) AS total FROM conversation_messages").get();
    assert.equal(count?.total, 16);
  } finally {
    database.close();
  }
});

test("records accepted, failed, and uncertain send outcomes and continues after errors", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "along-delivery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "test.sqlite");
  const store = new ConversationStore(path);
  t.after(() => store.close());
  const logs: string[] = [];
  const engine = new InteractionEngine(store, { mode: "echo" }, (event) => logs.push(event));
  const lost = inbound("Alice", "lost", "Sensitive input");
  engine.receive({ ...lost, send: async () => { throw new Error("secret from network error"); } });
  engine.receive({ ...inbound("Alice", "failed", "Failure"), send: async () => ({ status: "failed" }) });
  engine.receive(inbound("Alice", "ok", "Made it"));
  await engine.drain();

  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const outcomes = database.prepare("SELECT message_id, status, outbound_message_id FROM inbound_receipts ORDER BY rowid").all();
    assert.deepEqual(outcomes.map((row) => ({ ...row })), [
      { message_id: "lost", status: "uncertain", outbound_message_id: null },
      { message_id: "failed", status: "failed", outbound_message_id: null },
      { message_id: "ok", status: "accepted", outbound_message_id: "reply-ok" },
    ]);
  } finally {
    database.close();
  }
  assert.deepEqual(engine.recentContext("imessage", "Alice").filter((message) => message.direction === "outbound").map((message) => message.text), ["Echo: Made it"]);
  assert.doesNotMatch(logs.join("\n"), /Sensitive input|secret from network error/);
});

test("deduplicates a reply interrupted before the provider acknowledgement was recorded", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "along-interrupted-"));
  const path = join(directory, "test.sqlite");
  const { message } = inbound("Alice", "interrupted", "Please reply");
  const beforeInterruption = new ConversationStore(path);
  assert.equal(beforeInterruption.recordInbound(message), true);
  beforeInterruption.beginSend(message);
  beforeInterruption.close();

  const reopened = new ConversationStore(path);
  t.after(() => {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const engine = new InteractionEngine(reopened, { mode: "echo" }, () => {});
  const replies: string[] = [];
  engine.receive(inbound("Alice", "interrupted", "Please reply", (text) => replies.push(text)));
  await engine.drain();
  assert.deepEqual(replies, []);
  assert.deepEqual(engine.recentContext("imessage", "Alice"), [message]);

  const database = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(database.prepare("SELECT status FROM inbound_receipts").get()?.status, "uncertain");
  } finally {
    database.close();
  }
});

test("uses a safe reply after model failure and keeps handling messages", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const replies: string[] = [];
  const logs: string[] = [];
  const engine = new InteractionEngine(store, { mode: "ai", ai: {
    generate: async (history) => {
      if (history.at(-1)?.content === "First") throw new Error("private model error text");
      return "Ollama is back";
    },
  } }, (event) => logs.push(event));
  const recordReply = (text: string) => replies.push(text);
  engine.receive(inbound("Alice", "1", "First", recordReply));
  engine.receive(inbound("Alice", "2", "Second", recordReply));
  await engine.drain();
  assert.deepEqual(replies, ["I couldn't generate a reply just now. Please try again.", "Ollama is back"]);
  assert.doesNotMatch(logs.join("\n"), /private model error text/);
});

test("shutdown cancels an active generation and stops accepting new messages", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const started = Promise.withResolvers<void>();
  const replies: string[] = [];
  const engine = new InteractionEngine(store, { mode: "ai", ai: {
    generate: async (_history, signal) => {
      started.resolve();
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  } }, () => {});
  const recordReply = (text: string) => replies.push(text);
  engine.receive(inbound("Alice", "1", "Active", recordReply));
  await started.promise;
  engine.stopAccepting();
  engine.receive(inbound("Alice", "2", "Too late", recordReply));
  engine.abortPending();
  await engine.drain();
  assert.deepEqual(replies, []);
  assert.deepEqual(engine.recentContext("imessage", "Alice").map((message) => message.text), ["Active"]);
});

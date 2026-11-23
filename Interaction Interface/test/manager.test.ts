import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";
import { InteractionEngine } from "../src/engine.ts";
import { HttpHarnessRelay } from "../src/harness.ts";
import type { IncomingMessage } from "../src/messaging.ts";
import { ConversationStore } from "../src/store.ts";

const MANAGER = "+14155550123";
const API_KEY = "manager-test-key";
const TIMESTAMP = "2026-11-21T17:00:00.000Z";
const env = {
  SPECTRUM_PROJECT_ID: "test-project",
  SPECTRUM_PROJECT_SECRET: "test-project-secret",
  ALLOWED_PHONE_NUMBERS: MANAGER,
  PHOTON_AGENT_API_KEY: API_KEY,
  MODE: "agenttest1",
};

function inbound(messageId: string, text: string, sent: string[]): IncomingMessage {
  const message = {
    provider: "imessage", conversationId: "manager-space", messageId, senderId: MANAGER,
    text, timestamp: TIMESTAMP, direction: "inbound" as const,
  };
  return {
    message,
    async send(reply) {
      sent.push(reply);
      return {
        status: "accepted",
        message: { ...message, messageId: `reply-${messageId}`, senderId: "assistant", text: reply, direction: "outbound" },
      };
    },
  };
}

test("manager mode requires one phone and a key and uses a dedicated receipt database", () => {
  const config = readConfig(env);
  assert.ok(config.mode === "agenttest1");
  assert.equal(config.photonAgentApiKey, API_KEY);
  assert.deepEqual([...config.allowedPhoneNumbers], [MANAGER]);
  assert.equal(config.databasePath, join(".data", "agenttest1", "test-project.sqlite"));
  assert.equal(config.allowGroups, false);
  assert.throws(() => readConfig({ ...env, ALLOWED_PHONE_NUMBERS: `${MANAGER},${MANAGER}` }), /one manager phone/);
  assert.throws(() => readConfig({ ...env, PHOTON_AGENT_API_KEY: "", HARNESS_API_KEY: "other-key" }), /PHOTON_AGENT_API_KEY/);
  assert.throws(() => readConfig({ ...env, HARNESS_URL: "https://user:secret@example.com" }), /HARNESS_URL/);
  const legacy = readConfig({ ...env, MODE: "harness" });
  assert.equal(legacy.databasePath, join(".data", "test-project.sqlite"));
  assert.equal(legacy.allowGroups, true);
});

test("the manager relay retries a busy turn with the original provider envelope and deadline", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const request: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length === 1) return Response.json({ code: "busy" }, { status: 409 });
    return Response.json({ reply: "Ticket #12 is open.", status: "completed", executionId: "run-1", replayed: true });
  };
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001/", API_KEY, request, 4000, "agenttest1");
  const input = inbound("notice-12", "List open tickets.", []).message;
  const reply = await relay.relay(input, new AbortController().signal);

  assert.equal(reply, "Ticket #12 is open.");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "http://127.0.0.1:3001/api/manager/messages");
  assert.equal(new Headers(calls[0].init?.headers).get("authorization"), `Bearer ${API_KEY}`);
  assert.equal(calls[0].init?.redirect, "manual");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    conversationId: "manager-space", messageId: "notice-12", sender: MANAGER,
    text: "List open tickets.", sentAt: TIMESTAMP,
  });
  assert.deepEqual(calls[0], calls[1]);
});

test("the manager relay declines a conversation mismatch without retrying or replying", async () => {
  let calls = 0;
  const request: typeof fetch = async () => {
    calls++;
    return Response.json({ code: "conversation_mismatch", error: "private diagnostic" }, { status: 409 });
  };
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001", API_KEY, request, 4000, "agenttest1");
  assert.equal(await relay.relay(inbound("other-thread", "Hello", []).message, new AbortController().signal), null);
  assert.equal(calls, 1);
});

test("the manager relays once more after a network failure without leaking failure details", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  let calls = 0;
  const request: typeof fetch = async () => {
    if (++calls === 1) {
      return Response.json({ reply: "An earlier reply.", status: "completed", executionId: "run-1", replayed: false });
    }
    throw new TypeError("private transport diagnostic");
  };
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001", API_KEY, request, 4000, "agenttest1");
  const logs: string[] = [];
  const sent: string[] = [];
  const engine = new InteractionEngine(store, { mode: "agenttest1", harness: relay }, (line) => logs.push(line));
  const message = inbound("lost", "Create a task.", sent);
  engine.receive(inbound("initial", "Hello.", sent));
  engine.receive(message);
  await engine.drain();
  engine.receive(message);
  await engine.drain();
  assert.equal(calls, 3);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], "An earlier reply.");
  assert.match(sent[1], /couldn't verify the outcome/);
  assert.doesNotMatch(logs.join("\n"), /private transport diagnostic|Create a task/);
});

test("an outage leaves unverified spaces quiet and allows the original message to be redelivered", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  let unavailable = true;
  const engine = new InteractionEngine(store, { mode: "agenttest1", harness: {
    async relay() {
      if (unavailable) throw new TypeError("connection interrupted");
      return "First manager reply.";
    },
  } }, () => {});
  const primary: string[] = [];
  const original = inbound("same-id", "What is open?", primary);
  engine.receive(original);
  await engine.drain();
  assert.deepEqual(primary, []);
  assert.deepEqual(engine.recentContext("imessage", "manager-space"), [original.message]);

  unavailable = false;
  engine.receive(original);
  await engine.drain();
  assert.deepEqual(primary, ["First manager reply."]);

  unavailable = true;
  const other: string[] = [];
  const unverified = inbound("other-id", "Hello.", other);
  engine.receive({ ...unverified, message: { ...unverified.message, conversationId: "other-space" } });
  await engine.drain();
  assert.deepEqual(other, []);
});

test("manager redelivery after a restart resumes the exact inbound receipt until a send is attempted", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "along-manager-receipts-"));
  const path = join(directory, "receipts.sqlite");
  const sent: string[] = [];
  const ready = inbound("ready", "What is open?", sent);
  const uncertain = inbound("uncertain", "What did you change?", sent);
  const original = new ConversationStore(path);
  assert.equal(original.recordInbound(ready.message, true), true);
  assert.equal(original.recordInbound(uncertain.message, true), true);
  assert.equal(original.beginSend(uncertain.message), true);
  for (let index = 0; index < 16; index++) {
    original.recordInbound(inbound(`later-${index}`, "Later message", sent).message, true);
  }
  original.close();

  const restored = new ConversationStore(path);
  t.after(() => {
    restored.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const relayed: string[] = [];
  const engine = new InteractionEngine(restored, { mode: "agenttest1", harness: {
    async relay(message) {
      relayed.push(message.messageId);
      return "You have one open task.";
    },
  } }, () => {});
  engine.receive({ ...ready, message: { ...ready.message, text: "Changed payload" } });
  engine.receive(ready);
  engine.receive(ready);
  engine.receive(uncertain);
  await engine.drain();

  assert.deepEqual(relayed, ["ready"]);
  assert.deepEqual(sent, ["You have one open task."]);
});

test("only one listener can claim a manager reply for an existing receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "along-manager-claim-"));
  const path = join(directory, "receipts.sqlite");
  const first = new ConversationStore(path);
  const second = new ConversationStore(path);
  t.after(() => {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const bothWaiting = Promise.withResolvers<void>();
  let requests = 0;
  const mode = { mode: "agenttest1" as const, harness: {
    async relay() {
      if (++requests === 2) bothWaiting.resolve();
      await bothWaiting.promise;
      return "Same saved reply.";
    },
  } };
  const left = new InteractionEngine(first, mode, () => {});
  const right = new InteractionEngine(second, mode, () => {});
  const sent: string[] = [];
  const message = inbound("same-id", "List tickets.", sent);
  left.receive(message);
  right.receive(message);
  await Promise.all([left.drain(), right.drain()]);
  assert.deepEqual(sent, ["Same saved reply."]);
});

test("receipt migration preserves deduplication for a pre-existing listener database", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "along-legacy-receipts-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`
      CREATE TABLE inbound_receipts (
        provider TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('received', 'accepted', 'failed', 'uncertain')),
        outbound_message_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider, conversation_id, message_id)
      ) STRICT;
      INSERT INTO inbound_receipts VALUES ('imessage', 'manager-space', 'old-id', 'accepted', 'sent-id', '2026-11-21T17:00:00Z');
    `);
  } finally {
    legacy.close();
  }
  const migrated = new ConversationStore(path);
  try {
    assert.equal(migrated.recordInbound(inbound("old-id", "An earlier message", []).message), false);
    assert.equal(migrated.recordInbound(inbound("new-id", "A new message", []).message), true);
  } finally {
    migrated.close();
  }
});

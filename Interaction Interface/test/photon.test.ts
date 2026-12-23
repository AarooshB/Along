import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "@photon-ai/api";
import { InteractionEngine } from "../src/engine.ts";
import type { IncomingMessage, SendResult } from "../src/messaging.ts";
import type { Event } from "@photon-ai/api/2026-07-01";
import { mapPhotonEvent, normalizePhotonMessage, PhotonMessagingProvider, type PhotonEvent } from "../src/photon.ts";
import { ConversationStore } from "../src/store.ts";

const ALICE = "+14155550123";
const BOB = "+14155550124";
const ALLOWED = new Set([ALICE, BOB]);
const CREDENTIALS = { projectId: "pho_prj_example", apiKey: "pho_sk_example", agentHandle: "+14155550100", databasePath: ":memory:" };
const TIMESTAMP = new Date("2026-11-21T17:00:00.000Z");

function photonEvent(
  changes: Partial<PhotonEvent[1]> = {},
  spaceChanges: Partial<PhotonEvent[0]> = {},
): PhotonEvent {
  return [{
    id: "space-A",
    type: "dm",
    send: async () => ({ id: "sent-1", timestamp: TIMESTAMP, isSent: true }),
    ...spaceChanges,
  }, {
    id: "received-1",
    platform: "imessage",
    direction: "inbound",
    sender: { id: ALICE },
    content: { type: "text", text: "Hello" },
    timestamp: TIMESTAMP,
    ...changes,
  }];
}

function mockStream(events: readonly PhotonEvent[]) {
  const consumed = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  async function* messages() {
    yield* events;
    consumed.resolve();
    await closed.promise;
  }
  return {
    consumed: consumed.promise,
    connection: { messages: messages(), stop: async () => closed.resolve() },
  };
}

test("normalizes a Photon direct text", () => {
  assert.deepEqual(normalizePhotonMessage(photonEvent(), ALLOWED), {
    provider: "imessage",
    conversationId: "space-A",
    messageId: "received-1",
    senderId: ALICE,
    timestamp: TIMESTAMP.toISOString(),
    text: "Hello",
    direction: "inbound",
  });
});

test("ignores outbound, group, unsupported, empty, and unauthorized events", () => {
  const ignored = [
    photonEvent({ direction: "outbound" }),
    photonEvent({}, { type: "group" }),
    photonEvent({ content: { type: "attachment" } }),
    photonEvent({ content: { type: "reaction" } }),
    photonEvent({ content: { type: "text", text: "  " } }),
    photonEvent({ content: { type: "text", text: 123 } }),
    photonEvent({ sender: { id: "+14155550125" } }),
    photonEvent({ sender: undefined }),
    photonEvent({ platform: "other" }),
    photonEvent({ timestamp: new Date(NaN) }),
    photonEvent({ id: "" }),
  ];
  for (const event of ignored) assert.equal(normalizePhotonMessage(event, ALLOWED), undefined);
});

test("maps only Photon 2.0 human messages to the configured project and line", () => {
  const projectId = CREDENTIALS.projectId;
  const agentHandle = CREDENTIALS.agentHandle;
  const sample = {
    unknown: false, type: "message.received", source: "imessage.photon",
    data: { projectId, object: {
      id: "received-1", projectId, platform: "imessage", status: "received",
      sentBy: { id: "person", handle: ALICE, platform: "imessage", kind: "human", projectId },
      receivedBy: { id: "agent", handle: agentHandle, platform: "imessage", kind: "agent", projectId, details: { type: "dedicated" } },
      space: { id: "space-A", kind: "direct", platform: "imessage", projectId },
      content: { type: "text", format: "plain", text: "Hello" }, timestamps: { receivedAt: TIMESTAMP.toISOString() },
    } },
  };
  const map = (value: unknown) => mapPhotonEvent(value as Event, projectId, agentHandle, () => photonEvent()[0]);
  assert.equal(map(sample)?.[1].sender?.id, ALICE);
  assert.equal(map(sample)?.[1].timestamp.toISOString(), TIMESTAMP.toISOString());
  for (const edit of [
    (v: typeof sample) => { v.data.projectId = "other"; },
    (v: typeof sample) => { v.data.object.sentBy.kind = "agent"; },
    (v: typeof sample) => { v.data.object.receivedBy.handle = BOB; },
    (v: typeof sample) => { v.data.object.status = "delivered"; },
    (v: typeof sample) => { v.data.object.content.type = "reaction"; },
    (v: typeof sample) => { v.data.object.space.kind = "group"; v.data.object.receivedBy.details.type = "shared"; },
  ]) {
    const value = structuredClone(sample);
    edit(value);
    assert.equal(map(value), undefined);
  }
  const group = structuredClone(sample);
  group.data.object.space.kind = "group";
  assert.ok(map(group));
});

test("routes an echo to each original space and ignores redelivery and self echoes", async () => {
  const delivered: Array<{ space: string; text: string }> = [];
  function replyIn(space: string): PhotonEvent[0]["send"] {
    return async (text) => {
      delivered.push({ space, text });
      return { id: `sent-${space}`, timestamp: TIMESTAMP, isSent: true, sendErrorCode: 0 };
    };
  }
  const alice = photonEvent({}, { send: replyIn("space-A") });
  const bob = photonEvent({ sender: { id: BOB }, content: { type: "text", text: "Hi" } }, {
    id: "space-B",
    send: replyIn("space-B"),
  });
  const outbound = photonEvent({ direction: "outbound" }, { send: replyIn("unexpected") });
  const stream = mockStream([alice, alice, outbound, bob]);
  const store = new ConversationStore(":memory:");
  const engine = new InteractionEngine(store, { mode: "echo" }, () => {});
  const adapter = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => stream.connection);
  const controller = new AbortController();
  adapter.onMessage((incoming) => engine.receive(incoming));
  const listener = adapter.start(controller.signal);

  try {
    await stream.consumed;
    await engine.drain();
    assert.deepEqual(delivered, [
      { space: "space-A", text: "Echo: Hello" },
      { space: "space-B", text: "Echo: Hi" },
    ]);
    assert.deepEqual(engine.recentContext("imessage", "space-A").map((message) => message.text), ["Hello", "Echo: Hello"]);
    assert.deepEqual(engine.recentContext("imessage", "space-B").map((message) => message.text), ["Hi", "Echo: Hi"]);
  } finally {
    controller.abort();
    await listener;
    await engine.drain();
    store.close();
  }
});

test("reports provider rejection separately from an unconfirmed send", async () => {
  const rejected = photonEvent({}, {
    send: async () => ({ id: "rejected-1", timestamp: TIMESTAMP, isSent: false, sendErrorCode: 1 }),
  });
  const disconnected = photonEvent({}, { send: async () => { throw new Error("lost acknowledgement"); } });
  const forbidden = photonEvent({}, {
    send: async () => { throw new ApiError("private provider message", { status: 403, headers: new Headers(), body: {} }); },
  });
  const stream = mockStream([rejected, disconnected, forbidden]);
  const replies: Promise<SendResult>[] = [];
  const adapter = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => stream.connection);
  const controller = new AbortController();
  adapter.onMessage((incoming) => { replies.push(incoming.send("Test reply")); });
  const listener = adapter.start(controller.signal);

  try {
    await stream.consumed;
    assert.deepEqual(await Promise.all(replies), [
      { status: "failed", providerMessageId: "rejected-1" },
      { status: "uncertain" },
      { status: "failed" },
    ]);
  } finally {
    controller.abort();
    await listener;
  }
});

test("retries a transient startup failure and reconnects after the stream closes", { timeout: 10_000 }, async () => {
  const stream = mockStream([photonEvent()]);
  const received: IncomingMessage[] = [];
  const logs: string[] = [];
  let attempts = 0;
  let previousClosed = false;
  const adapter = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, (event) => logs.push(event), async () => {
    attempts++;
    if (attempts === 1) throw new Error("transient failure with private provider details");
    if (attempts === 2) {
      return {
        messages: (async function* () {})(),
        stop: async () => { previousClosed = true; },
      };
    }
    return stream.connection;
  });
  const controller = new AbortController();
  adapter.onMessage((incoming) => { received.push(incoming); });
  const listener = adapter.start(controller.signal);

  try {
    await stream.consumed;
    assert.equal(attempts, 3);
    assert.equal(previousClosed, true);
    assert.equal(received.length, 1);
    assert.match(logs.join("\n"), /Retrying in 1s[\s\S]*Retrying in 2s/);
    assert.doesNotMatch(logs.join("\n"), /private provider details|pho_sk_example/);
  } finally {
    controller.abort();
    await listener;
  }
});

test("a redelivery after reconnect can use the new space if no send was attempted", { timeout: 5_000 }, async () => {
  const relayStarted = Promise.withResolvers<void>();
  const releaseRelay = Promise.withResolvers<void>();
  const disconnect = Promise.withResolvers<void>();
  const firstClosed = Promise.withResolvers<void>();
  let staleSends = 0;
  const delivered: string[] = [];
  const original = photonEvent({}, { send: async () => {
    staleSends++;
    throw new Error("Provider connection is already closed");
  } });
  const refreshed = photonEvent({}, { send: async (text) => {
    delivered.push(text);
    return { id: "reply-1", timestamp: TIMESTAMP, isSent: true };
  } });
  const stream = mockStream([refreshed]);
  const store = new ConversationStore(":memory:");
  let relays = 0;
  const engine = new InteractionEngine(store, {
    mode: "agenttest1",
    harness: { async relay() {
      if (++relays === 1) {
        relayStarted.resolve();
        await releaseRelay.promise;
      }
      return "The stored reply.";
    } },
  }, () => {});
  let opens = 0;
  const adapter = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => {
    if (++opens > 1) return stream.connection;
    return {
      messages: (async function* () {
        yield original;
        await disconnect.promise;
        throw new Error("Stream disconnected while the turn was running");
      })(),
      stop: async () => { firstClosed.resolve(); },
    };
  });
  const controller = new AbortController();
  adapter.onMessage((incoming) => engine.receive(incoming));
  const listener = adapter.start(controller.signal);
  try {
    await relayStarted.promise;
    disconnect.resolve();
    await firstClosed.promise;
    releaseRelay.resolve();
    await stream.consumed;
    await engine.drain();
    assert.equal(staleSends, 0);
    assert.deepEqual(delivered, ["The stored reply."]);
    assert.equal(relays, 2);
  } finally {
    disconnect.resolve();
    releaseRelay.resolve();
    controller.abort();
    await listener;
    await engine.drain();
    store.close();
  }
});

test("delivers an ordered reply once per authorized message in a mixed burst", { timeout: 5_000 }, async () => {
  const firstStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const relayed: string[] = [];
  const delivered: string[] = [];
  const expected: string[] = [];
  const events: PhotonEvent[] = [];
  for (let index = 0; index < 96; index++) {
    const id = `burst-${index}`;
    expected.push(id);
    const allowed = photonEvent({
      id, content: { type: "text", text: `Manager message ${index}` },
    }, { send: async () => {
      delivered.push(id);
      return { id: `sent-${id}`, timestamp: TIMESTAMP, isSent: true };
    } });
    events.push(
      ...Array<PhotonEvent>(5).fill(allowed),
      photonEvent({ id: `unauthorized-${index}`, sender: { id: BOB } }),
      photonEvent({ id: `group-${index}` }, { type: "group" }),
    );
  }

  const stream = mockStream(events);
  const store = new ConversationStore(":memory:");
  const engine = new InteractionEngine(store, {
    mode: "agenttest1",
    harness: { async relay(message) {
      relayed.push(message.messageId);
      if (message.messageId === expected[0]) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return `Reply ${message.messageId}`;
    } },
  }, () => {});
  const adapter = new PhotonMessagingProvider(CREDENTIALS, new Set([ALICE]), () => {}, async () => stream.connection);
  const controller = new AbortController();
  adapter.onMessage((incoming) => engine.receive(incoming));
  const listener = adapter.start(controller.signal);
  try {
    await Promise.all([stream.consumed, firstStarted.promise]);
    assert.deepEqual(relayed, [expected[0]]);
    releaseFirst.resolve();
    await engine.drain();
    assert.deepEqual(relayed, expected);
    assert.deepEqual(delivered, expected);
    assert.equal(engine.recentContext("imessage", "space-A").length, 16);
  } finally {
    releaseFirst.resolve();
    controller.abort();
    await listener;
    await engine.drain();
    store.close();
  }
});

test("fails promptly on invalid Photon 2.0 credentials with a safe diagnostic", async () => {
  let attempts = 0;
  const adapter = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => {
    attempts++;
    throw new ApiError("private response including credentials", { status: 401, headers: new Headers(), body: {} });
  });
  adapter.onMessage(() => {});
  await assert.rejects(adapter.start(new AbortController().signal), { message: /Check your Photon 2.0 project credentials/ });
  assert.equal(attempts, 1);
});

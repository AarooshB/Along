import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SpectrumCloudError } from "spectrum-ts";
import { readConfig } from "../src/config.ts";
import { InteractionEngine } from "../src/engine.ts";
import { type HarnessOutbox, type OutboxMessage, TurnPendingError } from "../src/harness.ts";
import type { IncomingMessage, SendResult } from "../src/messaging.ts";
import { normalizePhotonMessage, PhotonMessagingProvider, type PhotonEvent } from "../src/photon.ts";
import { ConversationStore } from "../src/store.ts";

const ALICE = "+14155550123";
const BOB = "+14155550124";
const ALLOWED = new Set([ALICE, BOB]);
const CREDENTIALS = { projectId: "example-project", projectSecret: "example-secret" };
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
    send: async () => { throw Object.assign(new Error("private provider message"), { grpcCode: 7 }); },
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
  adapter.onMessage((incoming) => received.push(incoming));
  const listener = adapter.start(controller.signal);

  try {
    await stream.consumed;
    assert.equal(attempts, 3);
    assert.equal(previousClosed, true);
    assert.equal(received.length, 1);
    assert.match(logs.join("\n"), /Retrying in 1s[\s\S]*Retrying in 2s/);
    assert.doesNotMatch(logs.join("\n"), /private provider details|example-secret/);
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

test("fails promptly on invalid Stable credentials with a safe diagnostic", async () => {
  let attempts = 0;
  const adapter = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => {
    attempts++;
    throw new SpectrumCloudError(401, "UNAUTHORIZED", "private response including credentials");
  });
  adapter.onMessage(() => {});
  await assert.rejects(adapter.start(new AbortController().signal), { message: /Check your Stable project credentials/ });
  assert.equal(attempts, 1);
});

test("a relay to an allowed person uses their DM, never the group they last texted in", async () => {
  const relayed: Array<[string, string]> = [];
  const sentTo = (name: string): PhotonEvent[0]["send"] => async (text) => {
    relayed.push([name, text]);
    return { id: "ok", isSent: true, timestamp: TIMESTAMP };
  };
  const stream = mockStream([
    photonEvent({ sender: { id: BOB } }, { id: "bob-dm", send: sentTo("bob-dm") }),
    photonEvent({ id: "2", sender: { id: BOB } }, { type: "group", id: "group", send: sentTo("group") }),
    photonEvent({ id: "3" }, { type: "group", id: "group", send: sentTo("group") }),
  ]);
  const connection = {
    ...stream.connection,
    direct: async (handle: string) => ({ id: handle, type: "dm" as const, send: sentTo(handle) }),
  };
  const adapter = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => connection, { allowGroups: true });
  const controller = new AbortController();
  let captured: IncomingMessage | undefined;
  adapter.onMessage((incoming) => { captured = incoming; });
  const listener = adapter.start(controller.signal);
  try {
    await stream.consumed;
    assert.ok(captured?.sendTo);
    assert.equal(await captured.sendTo(BOB, "Private for Bob"), "accepted");
    assert.equal(await captured.sendTo(ALICE, "Private for Alice"), "accepted");
    assert.equal(await captured.sendTo("+14155550999", "Unlisted"), "failed");
    assert.deepEqual(relayed, [["bob-dm", "Private for Bob"], [ALICE, "Private for Alice"]]);
  } finally {
    controller.abort();
    await listener;
  }
});

test("accepts the new text of a threaded reply, ignoring its quoted message and provider-generated replies", () => {
  const reply = { type: "reply", content: { type: "text", text: "Along, what's open?" }, target: { content: { type: "text", text: "delete the report" } } };
  const event = photonEvent({ content: reply }, { type: "group" });
  assert.equal(normalizePhotonMessage(event, ALLOWED, { allowGroups: true })?.text, "Along, what's open?");
  for (const flag of ["isAutoReply", "isServiceMessage", "isSystemMessage", "isSpam", "isCorrupt"]) {
    assert.equal(normalizePhotonMessage(photonEvent({ [flag]: true }), ALLOWED), undefined);
  }
});

test("a native group mention or a reply to Along addresses only this group", () => {
  const own = "+14155550125";
  const space = { type: "group" as const, phone: own };
  const message = { content: { type: "text", text: "Where are you? Sam" }, mentions: [{ start: 15, length: 3, address: own }] };
  const normalize = (event: PhotonEvent) => normalizePhotonMessage(event, ALLOWED, { allowGroups: true })?.text;
  assert.equal(normalize(photonEvent(message, space)), "@along Where are you?");
  assert.equal(normalize(photonEvent(message, { ...space, phone: BOB })), message.content.text);
  const reply = (id: string) => ({ type: "reply", content: { type: "text", text: "And tomorrow?" }, target: { direction: "outbound", space: { id } } });
  assert.equal(normalize(photonEvent({ content: reply("space-A") }, space)), "@along And tomorrow?");
  assert.equal(normalize(photonEvent({ content: reply("elsewhere") }, space)), "And tomorrow?");
});

test("only explicitly enabled, authenticated staff mode can poll for proactive iMessage sends", () => {
  const env = {
    SPECTRUM_PROJECT_ID: "project", SPECTRUM_PROJECT_SECRET: "secret", ALLOWED_PHONE_NUMBERS: ALICE,
    MODE: "harness", HARNESS_API_KEY: "key",
  };
  assert.equal(readConfig(env).instantRelay, false);
  assert.equal(readConfig({ ...env, IMESSAGE_RELAY: "instant" }).instantRelay, true);
  assert.equal(readConfig({ ...env, MODE: "manager", PHOTON_AGENT_API_KEY: "key", IMESSAGE_RELAY: "instant" }).instantRelay, false);
  assert.equal(readConfig({ ...env, MODE: "echo", IMESSAGE_RELAY: "instant" }).instantRelay, false);
  assert.throws(() => readConfig({ ...env, IMESSAGE_RELAY: "instant", HARNESS_API_KEY: "" }), /HARNESS_API_KEY/);
});

test("instant iMessage reminders reach one allowed DM or the exact observed group and line across restarts", { timeout: 5_000 }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "along-photon-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "receipts.sqlite");
  const line = "+14155550120";
  const delivered: [string, string][] = [];
  const sent = (id: string): PhotonEvent[0]["send"] => async (text) => {
    delivered.push([id, text]);
    return { id: "receipt", timestamp: TIMESTAMP };
  };
  const group = { id: "staff", type: "group" as const, phone: line, send: sent("staff") };
  const received = [
    photonEvent({}, { id: "alice", send: sent("alice") }),
    photonEvent({ id: "staff-in" }, group),
    photonEvent({ id: "unknown-in", sender: { id: "+14155550199" } }, { ...group, id: "unknown" }),
  ];
  const first: OutboxMessage = {
    id: 1, toConversation: "staff", text: "Remember the keys", attempt: 1, deliveryId: "11111111-1111-4111-8111-111111111111",
  };
  const second = { id: 2, toPhone: ALICE, text: "Bring the forms" };
  const requests: [string, string][] = [];
  const reports: [number, string, number?, string?][] = [];
  const channels: string[] = [];
  const process = async (events: PhotonEvent[], batch: OutboxMessage[], mismatch?: Partial<PhotonEvent[0]>) => {
    const store = new ConversationStore(path);
    const stream = mockStream(events);
    const finished = Promise.withResolvers<void>();
    const controller = new AbortController();
    let claimed = false;
    let count = 0;
    const harness: HarnessOutbox = {
      claimOutbox: async (_, channel) => {
        if (claimed) return [];
        claimed = true;
        channels.push(channel);
        await stream.consumed;
        return batch;
      },
      reportOutbox: async (id, result, _, attempt, deliveryId) => {
        reports.push([id, result, attempt, deliveryId]);
        if (++count === batch.length) finished.resolve();
      },
    };
    const connection = {
      ...stream.connection,
      group: async (id: string, phone: string) => {
        requests.push([id, phone]);
        return { ...group, ...mismatch };
      },
    };
    const provider = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => connection, {
      allowGroups: true, outbox: { harness, receipts: store.photonOutbox() },
    });
    provider.onMessage(() => {});
    const running = provider.start(controller.signal);
    try {
      await finished.promise;
    } finally {
      controller.abort();
      await running;
      store.close();
    }
  };
  await process(received, [first, second, { id: 3, toConversation: "unknown", text: "no" }, { id: 4, toPhone: "+14155550199", text: "no" }]);
  await process([], [{ ...first, attempt: 2 }, { id: 5, toConversation: "staff", text: "After restart" }]);
  await process([], [{ id: 6, toConversation: "staff", text: "no" }], { id: "not-staff" });
  await process([], [{ id: 7, toConversation: "staff", text: "no" }], { type: "dm" });
  await process([], [{ id: 8, toConversation: "staff", text: "no" }], { phone: "+14155550121" });
  assert.deepEqual(delivered, [["staff", first.text], ["alice", second.text], ["staff", "After restart"]]);
  assert.deepEqual(requests, Array(4).fill(["staff", line]));
  assert.deepEqual(channels, Array(5).fill("imessage"));
  assert.deepEqual(reports.map(([, status]) => status), ["accepted", "accepted", "failed", "failed", "accepted", "accepted", "failed", "failed", "failed"]);
  assert.deepEqual(reports[4], [first.id, "accepted", 2, first.deliveryId]);
});

test("a busy Photon staff turn can recover its original receipt before a redelivery", { timeout: 3000 }, async t => {
  const store = new ConversationStore(":memory:", { keepContext: false });
  const sent: string[] = [], requests: string[] = [];
  const engine = new InteractionEngine(store, { mode: "harness", harness: {
    async relay(message) {
      requests.push(message.messageId);
      if (requests.length === 1) throw new TurnPendingError();
      return "Saved";
    },
  } }, () => {});
  const event = photonEvent({}, { send: async text => {
    sent.push(text);
    return { id: "reply", timestamp: TIMESTAMP, isSent: true };
  } });
  const stream = mockStream([event]);
  const provider = new PhotonMessagingProvider(CREDENTIALS, ALLOWED, () => {}, async () => stream.connection, { allowGroups: true });
  const stop = new AbortController();
  provider.onMessage(item => engine.receive(item));
  const listening = provider.start(AbortSignal.any([t.signal, stop.signal]));
  try {
    await stream.consumed;
    await engine.drain();
    assert.deepEqual(requests, ["received-1", "received-1"]);
    assert.deepEqual(sent, ["Saved"]);
  } finally {
    stop.abort();
    await listening;
    store.close();
  }
});

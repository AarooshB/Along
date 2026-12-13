import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractionEngine } from "../src/engine.ts";
import { HttpHarnessRelay } from "../src/harness.ts";
import type { IncomingMessage, NormalizedMessage, SendResult } from "../src/messaging.ts";
import { normalizePhotonMessage, type PhotonEvent } from "../src/photon.ts";
import { ConversationStore } from "../src/store.ts";

const TIMESTAMP = "2026-11-21T17:00:00.000Z";
const PRIYA = "+13105550103";

function inbound(text: string, chatType: "dm" | "group", sent: string[]): IncomingMessage {
  const message: NormalizedMessage = {
    provider: "imessage", conversationId: `space-${chatType}`, messageId: `${chatType}-${text}`, senderId: PRIYA,
    text, timestamp: TIMESTAMP, direction: "inbound", chatType,
  };
  return {
    message,
    async send(reply): Promise<SendResult> {
      sent.push(reply);
      return { status: "accepted", message: { ...message, messageId: `reply-${message.messageId}`, senderId: "assistant", text: reply, direction: "outbound" } };
    },
  };
}

test("relays the text, sender and chat type to the harness with the channel key", async () => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const request: typeof fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options?.headers as Record<string, string>, body: JSON.parse(String(options?.body)) });
    return Response.json({ reply: "Got it, Priya. Noted for the next schedule: you're unavailable Saturday.", route: "staff_text_ack" });
  };
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001/", "s3cret", request);
  const sent: string[] = [];
  const reply = await relay.relay(inbound("I can't work Saturday", "dm", sent).message, new AbortController().signal);

  assert.equal(reply, "Got it, Priya. Noted for the next schedule: you're unavailable Saturday.");
  assert.equal(calls[0].url, "http://127.0.0.1:3001/api/channels/imessage/inbound");
  assert.equal(calls[0].headers.authorization, "Bearer s3cret");
  assert.deepEqual(calls[0].body, {
    conversationId: "space-dm", messageId: "dm-I can't work Saturday", sender: PRIYA,
    text: "I can't work Saturday", sentAt: TIMESTAMP, chatType: "dm",
  });
});

test("stays silent when the harness returns no reply, and only apologises in a DM when it is down", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const sent: string[] = [];
  const silent = new InteractionEngine(store, { mode: "harness", harness: { relay: async () => null } }, () => {});
  silent.receive(inbound("I can't work Saturday", "group", sent));
  await silent.drain();
  assert.deepEqual(sent, []);

  const down = new InteractionEngine(store, {
    mode: "harness", harness: { relay: async () => { throw new Error("connection refused"); } },
  }, () => {});
  down.receive(inbound("Along, who's on Friday?", "group", sent));
  down.receive(inbound("Is the schedule out?", "dm", sent));
  await down.drain();
  assert.deepEqual(sent, ["I couldn't reach the team assistant just now. Please try again in a minute."]);
});

test("passes group texts through only when groups are enabled", () => {
  const event: PhotonEvent = [
    { id: "space-G", type: "group", send: async () => undefined },
    {
      id: "m-1", platform: "imessage", direction: "inbound", sender: { id: PRIYA },
      content: { type: "text", text: "I can't work Saturday" }, timestamp: new Date(TIMESTAMP),
    },
  ];
  const allowed = new Set([PRIYA]);
  assert.equal(normalizePhotonMessage(event, allowed), undefined);
  assert.equal(normalizePhotonMessage(event, allowed, { allowGroups: true })?.chatType, "group");
});

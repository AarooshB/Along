import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractionEngine } from "../src/engine.ts";
import { HttpHarnessRelay } from "../src/harness.ts";
import type { IncomingMessage, NormalizedMessage, OutboundFile, SendResult } from "../src/messaging.ts";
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

const UUID = "11111111-1111-4111-8111-111111111111";
const PDF = { id: UUID, name: "open-tasks-report.pdf", mimeType: "application/pdf" };

test("returns the files a harness turn created as attachments", async () => {
  const request: typeof fetch = async () =>
    Response.json({ reply: "I made the PDF report.", route: "agent", attachments: [PDF] });
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001/", "chan-key", request);
  const sent: string[] = [];
  const reply = await relay.relay(inbound("make a PDF of my open tasks", "dm", sent).message, new AbortController().signal);
  assert.deepEqual(reply, { text: "I made the PDF report.", attachments: [PDF], outbound: [] });
});

const RELAY = { toPhone: "+13105550401", text: "Maya asks: can I take Friday off?" };

test("returns outbound relay directives from a harness turn", async () => {
  const request: typeof fetch = async () => Response.json({ reply: "Passed it to Alex.", route: "agent", outbound: [RELAY] });
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001/", "chan-key", request);
  const sent: string[] = [];
  const reply = await relay.relay(inbound("ask the manager if I can take Friday off", "dm", sent).message, new AbortController().signal);
  assert.deepEqual(reply, { text: "Passed it to Alex.", attachments: [], outbound: [RELAY] });
});

test("delivers relayed messages to other people via sendTo", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const calls: Array<[string, string]> = [];
  const harness = { relay: async () => ({ text: "Passed it to Alex.", attachments: [], outbound: [RELAY] }) };
  const engine = new InteractionEngine(store, { mode: "harness", harness }, () => {});
  const sent: string[] = [];
  const base = inbound("ask the manager if I can take Friday off", "dm", sent);
  const incoming: IncomingMessage = { ...base, sendTo: async (handle, text) => { calls.push([handle, text]); return "accepted"; } };
  engine.receive(incoming);
  await engine.drain();
  assert.deepEqual(calls, [[RELAY.toPhone, RELAY.text]]);
});

test("downloads a channel artifact scoped to the sender, with the channel key and business token", async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const request: typeof fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options?.headers as Record<string, string> });
    return new Response(Buffer.from("%PDF-1.4 example"), { headers: { "content-type": "application/pdf" } });
  };
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001/", "chan-key", request, undefined, "harness", "biz-token");
  const file = await relay.download!(PDF, new AbortController().signal, "+15109631068");
  assert.equal(calls[0].url, `http://127.0.0.1:3001/api/channels/imessage/artifacts/${UUID}?sender=%2B15109631068`);
  assert.equal(calls[0].headers.authorization, "Bearer chan-key");
  assert.equal(calls[0].headers["x-along-business-token"], "biz-token");
  assert.equal(file.name, "open-tasks-report.pdf");
  assert.equal(file.mimeType, "application/pdf");
  assert.ok(file.bytes.length > 0);
});

test("sends the business token with the inbound relay when one is configured", async () => {
  const calls: Array<{ headers: Record<string, string> }> = [];
  const request: typeof fetch = async (_url, options) => {
    calls.push({ headers: options?.headers as Record<string, string> });
    return Response.json({ reply: "Got it.", route: "staff_text_ack" });
  };
  const relay = new HttpHarnessRelay("http://127.0.0.1:3001/", "chan-key", request, undefined, "harness", "biz-token");
  const sent: string[] = [];
  await relay.relay(inbound("I can't work Saturday", "dm", sent).message, new AbortController().signal);
  assert.equal(calls[0].headers.authorization, "Bearer chan-key");
  assert.equal(calls[0].headers["x-along-business-token"], "biz-token");
});

test("sends a file the harness returned, scoped to the sender", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  let downloadedSender: string | undefined;
  const files: OutboundFile[] = [];
  const harness = {
    relay: async () => ({ text: "I made the PDF report.", attachments: [PDF], outbound: [] }),
    download: async (_a: typeof PDF, _s: AbortSignal, sender?: string): Promise<OutboundFile> => {
      downloadedSender = sender;
      return { name: PDF.name, mimeType: PDF.mimeType, bytes: Buffer.from("%PDF") };
    },
  };
  const engine = new InteractionEngine(store, { mode: "harness", harness }, () => {});
  const sent: string[] = [];
  const base = inbound("make a PDF of my open tasks", "dm", sent);
  const incoming: IncomingMessage = { ...base, sendFile: async (f) => { files.push(f); return "accepted"; } };
  engine.receive(incoming);
  await engine.drain();
  assert.equal(downloadedSender, PRIYA);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, "open-tasks-report.pdf");
});

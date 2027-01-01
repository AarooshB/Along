import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
  const file = await relay.download!(PDF, new AbortController().signal, "+13105550401");
  assert.equal(calls[0].url, `http://127.0.0.1:3001/api/channels/imessage/artifacts/${UUID}?sender=%2B13105550401`);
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

test("staff retries a lost response once with the original envelope, and discards conflicts", async () => {
  const calls: RequestInit[] = [];
  const relay = new HttpHarnessRelay("http://h", "key", async (_, init) => {
    calls.push(init!);
    if (calls.length === 1) throw new TypeError("dropped after processing");
    if (calls.length === 2) return Response.json({ reply: "Saved" });
    return Response.json({ error: "receipt conflict" }, { status: 409 });
  });
  const { signal } = new AbortController();
  const envelope = inbound("add a task", "dm", []).message;
  assert.equal(await relay.relay(envelope, signal), "Saved");
  assert.equal(calls[0].body, calls[1].body);
  assert.equal(calls[0].signal, calls[1].signal);
  assert.equal(await relay.relay({ ...envelope, text: "different" }, signal), null);
  assert.equal(calls.length, 3);
});

test("staff replays the original request if a result was truncated or failed in transit", async () => {
  for (const partial of [new Response('{"reply":"sav'), new Response(null, { status: 500 })]) {
    const calls: RequestInit[] = [];
    const relay = new HttpHarnessRelay("http://h", "key", async (_, init) => {
      calls.push(init!);
      return calls.length === 1 ? partial : Response.json({ reply: "Saved once" });
    }, 4000);
    const original = inbound("add a task", "dm", []).message;
    assert.equal(await relay.relay(original, new AbortController().signal), "Saved once");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body, calls[1].body);
    assert.equal(calls[0].signal, calls[1].signal);
  }
});

test("staff polls a busy receipt on the same deadline even after losing the initial response", async () => {
  const calls: RequestInit[] = [];
  const relay = new HttpHarnessRelay("http://h", "key", async (_, init) => {
    calls.push(init!);
    if (calls.length === 1) throw new TypeError("connection closed after processing began");
    if (calls.length === 2) return Response.json({ code: "busy" }, { status: 409 });
    return Response.json({ reply: "Saved once" });
  }, 4000);
  const original = inbound("add a task", "dm", []).message;
  assert.equal(await relay.relay(original, new AbortController().signal), "Saved once");
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(c => c.signal)).size, 1);
  assert.equal(new Set(calls.map(c => c.body)).size, 1);
});

test("a timeout during the original request or a busy retry keeps the inbox and send receipt recoverable", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  for (const reason of ["busy", "slow"]) {
    const sent: string[] = [];
    let answered = false;
    let done = 0;
    const harness = new HttpHarnessRelay("http://h", "key", async (_, init) => {
      if (answered) return Response.json({ reply: "Recovered" });
      if (reason === "slow") await delay(2000, undefined, { signal: init!.signal! });
      return Response.json({ code: "busy" }, { status: 409 });
    }, 60);
    const engine = new InteractionEngine(store, { mode: "harness", harness }, () => {});
    const input = { ...inbound("save it " + reason, "dm", sent), done: () => { done++; } };
    engine.receive(input);
    await engine.drain();
    assert.equal(done, 0);
    assert.deepEqual(sent, []);
    answered = true;
    engine.receive(input);
    await engine.drain();
    assert.equal(done, 1);
    assert.deepEqual(sent, ["Recovered"]);
  }
});

test("a disconnected staff turn can recover on redelivery; a silent group turn stays completed", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const sent: string[] = [];
  const relayed: string[] = [];
  const engine = new InteractionEngine(store, { mode: "harness", harness: { async relay(m) {
    relayed.push(m.text);
    return m.chatType === "group" ? null : "Got it";
  } } }, () => {});
  const dm = inbound("add a task", "dm", sent);
  engine.receive({ ...dm, canSend: () => false });
  await engine.drain();
  assert.deepEqual(sent, []);
  engine.receive({ ...dm, message: { ...dm.message, text: "changed" } });
  engine.receive(dm);
  engine.receive(dm);
  const group = inbound("free today", "group", sent);
  engine.receive(group);
  engine.receive(group);
  await engine.drain();
  assert.deepEqual(sent, ["Got it"]);
  assert.deepEqual(relayed.filter((text) => text !== dm.message.text), ["free today"]);
});

test("deduplicates files and relays inside a turn and sends one private failure note without leaking provider diagnostics", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const sent: string[] = [];
  const logs: string[] = [];
  const relayed: string[] = [];
  const files: string[] = [];
  const another = { ...RELAY, text: "Also bring keys" };
  const harness = {
    relay: async () => ({ text: "Okay", attachments: [PDF, PDF], outbound: [RELAY, RELAY, another] }),
    download: async () => ({ ...PDF, bytes: Buffer.from("pdf") }),
  };
  const engine = new InteractionEngine(store, { mode: "harness", harness }, (line) => logs.push(line));
  engine.receive({
    ...inbound("tell Alex and send a file", "dm", sent),
    async sendTo(_, text) { relayed.push(text); throw new Error("private network diagnostic"); },
    async sendFile(file) { files.push(file.name); return "accepted"; },
  });
  await engine.drain();
  assert.deepEqual(files, [PDF.name]);
  assert.deepEqual(relayed, [RELAY.text, another.text]);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /verify|confirm/);
  assert.doesNotMatch(logs.join(" "), /private network diagnostic/);
});

test("a response cannot turn a group reply into a private artifact download", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const sent: string[] = [];
  let downloads = 0;
  const harness = {
    relay: async () => ({ text: "Ask in a DM", attachments: [PDF], outbound: [] }),
    download: async () => { downloads++; return { ...PDF, bytes: Buffer.from("pdf") }; },
  };
  const engine = new InteractionEngine(store, { mode: "harness", harness }, () => {});
  engine.receive({ ...inbound("send report", "group", sent), sendFile: async () => "accepted" });
  await engine.drain();
  assert.equal(downloads, 0);
  assert.deepEqual(sent, ["Ask in a DM"]);
});

test("attachment downloads stop at the byte limit, including a chunked response", async () => {
  for (const length of ["9999999", "0"]) {
    let pulls = 0;
    let cancelled = false;
    const relay = new HttpHarnessRelay("http://h", "key", async () => new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(1024 * 1024));
        if (pulls === 10) controller.close();
      },
      cancel() { cancelled = true; },
    }), { headers: { "content-length": length } }));
    await assert.rejects(relay.download(PDF, new AbortController().signal, PRIYA), /too large/);
    assert.equal(cancelled, true);
    assert.ok(pulls <= (length === "0" ? 7 : 1));
  }
});

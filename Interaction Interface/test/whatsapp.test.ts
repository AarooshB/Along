import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { ConfigError, readWhatsAppConfig } from "../src/config.ts";
import { InteractionEngine } from "../src/engine.ts";
import { GreenApiClient, GreenApiError, phoneFromWhatsAppId } from "../src/greenApi.ts";
import { type HarnessOutbox, type HarnessReply, HttpHarnessRelay, TurnPendingError, type OutboxMessage } from "../src/harness.ts";
import type { NormalizedMessage } from "../src/messaging.ts";
import { ConversationStore } from "../src/store.ts";
import { readTextNotification, WhatsAppConnectionError, WhatsAppMessagingProvider } from "../src/whatsapp.ts";
import { WhatsAppStore } from "../src/whatsappStore.ts";

const ALEX = "+14155550901", MAYA = "+14155550902", STRANGER = "+14155550999", OWN = "+14155550900";
const GROUP = "120363000000000001@g.us", GROUP_2 = "120363000000000002@g.us", MAYA_LID = "155508384256027@lid";
const TOKEN = "secrettoken123";
const CREDENTIALS = { apiUrl: "https://api.test", mediaUrl: "https://media.test", instanceId: "7103000000", token: TOKEN };
const id = (phone: string) => `${phone.slice(1)}@c.us`;

/** An incoming text exactly as GREEN-API documents it. */
function incoming(text: string, options: { from?: string; chatId?: string; messageId?: string; type?: string; webhook?: string } = {}) {
  const sender = options.from ?? id(ALEX);
  const type = options.type ?? "textMessage";
  return {
    typeWebhook: options.webhook ?? "incomingMessageReceived",
    instanceData: { idInstance: 7103000000, wid: id(OWN), typeInstance: "whatsapp" },
    timestamp: 1588091580, idMessage: options.messageId ?? `m${++counter}`,
    senderData: { chatId: options.chatId ?? sender, chatName: "x", sender, senderName: "Somebody", senderContactName: "" },
    messageData: { typeMessage: type, ...(type === "textMessage" ? { textMessageData: { textMessage: text } } : { extendedTextMessageData: { text, stanzaId: "q" } }) },
  };
}
let counter = 0;

type Answer = { status?: number; json?: unknown; throws?: string };
class FakeGreenApi {
  queue: { receiptId: number; body: object }[] = [];
  calls: { method: string; name: string; body: Record<string, unknown> | undefined; host: string }[] = [];
  answers = new Map<string, Answer[]>();
  settings: Record<string, unknown> = { webhookUrl: "", incomingWebhook: "yes", stateWebhook: "yes" };
  states = ["authorized"];
  lids = new Map([[id(ALEX), "111@lid"], [id(MAYA), MAYA_LID]]);
  participants: object[] = [];
  private receipt = 0;

  push(...bodies: object[]) { for (const body of bodies) this.queue.push({ receiptId: ++this.receipt, body }); }
  sent() { return this.calls.filter((c) => c.name === "sendMessage").map((c) => [c.body!.chatId, c.body!.message]); }
  count(name: string) { return this.calls.filter((c) => c.name === name).length; }

  fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const [, instance, name, token, receipt] = url.pathname.split("/");
    assert.equal(instance, "waInstance7103000000");
    assert.equal(token, TOKEN);
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    this.calls.push({ method: init.method!, name, body, host: url.host });
    const planned = this.answers.get(name)?.shift();
    if (planned?.throws) throw Object.assign(new TypeError(`fetch failed ${input}`), { cause: { code: planned.throws } });
    if (planned) return new Response(planned.json === undefined ? "" : JSON.stringify(planned.json), { status: planned.status ?? 200 });
    await wait(1);
    const json = name === "receiveNotification" ? this.queue[0] ?? null
      : name === "deleteNotification" ? (this.queue = this.queue.filter((n) => n.receiptId !== Number(receipt)), { result: true })
      : name === "getWaSettings" ? { stateInstance: this.states.length > 1 ? this.states.shift() : this.states[0], phone: OWN.slice(1), chatId: "999000@lid" }
      : name === "getSettings" ? this.settings
      : name === "setSettings" ? { saveSettings: true }
      : name === "checkWhatsapp" ? { existsWhatsapp: true, chatId: this.lids.get(String(body!.chatId)) ?? "", phoneNumber: "" }
      : name === "getGroupData" ? { participants: this.participants }
      : { idMessage: `sent-${this.calls.length}` };
    return new Response(JSON.stringify(json), { status: 200 });
  }) as unknown as typeof fetch;
}

interface Run {
  api?: FakeGreenApi; path?: string; relay?: (m: NormalizedMessage) => Promise<string | HarnessReply | null>; outbox?: HarnessOutbox; lids?: Map<string, string>;
}
/** The real provider, engine and stores against a fake GREEN-API and a fake harness. */
function run(options: Run = {}) {
  const api = options.api ?? new FakeGreenApi();
  const logs: string[] = [];
  const seen: NormalizedMessage[] = [];
  const log = (line: string) => { logs.push(line); };
  const path = options.path ?? ":memory:";
  const store = new WhatsAppStore(path);
  const conversations = new ConversationStore(path);
  const provider = new WhatsAppMessagingProvider(new GreenApiClient(CREDENTIALS, api.fetch), store, {
    allowedPhoneNumbers: new Set([ALEX, MAYA]), retryMs: 1, outboxEveryMs: 2,
    ...(options.outbox ? { outbox: options.outbox } : {}), ...(options.lids ? { lids: options.lids } : {}),
  }, log);
  const engine = new InteractionEngine(conversations, {
    mode: "harness", harness: { relay: async (m) => { seen.push(m); return options.relay ? options.relay(m) : `re: ${m.text}`; }, download: async (a) => ({ ...a, bytes: Buffer.from("pdf") }) },
  }, log);
  provider.onMessage((m) => engine.receive(m));
  const stop = new AbortController();
  const running = provider.start(stop.signal);
  running.catch(() => {});
  return {
    api, logs, seen, running, store,
    /** Stops listening with a turn still open, like a killed process. */
    crash: async () => { stop.abort(); await running.catch(() => {}); },
    stop: async () => {
      engine.stopAccepting();
      await engine.drain();
      stop.abort();
      await running.catch(() => {});
      await engine.drain();
      store.close(); conversations.close();
      assert.ok(!logs.join("\n").includes(TOKEN), "the token must never be logged");
    },
  };
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 600; i++) { if (check()) return; await wait(3); }
  assert.fail(`timed out: ${what}`);
}

test("a direct text is relayed as that person and answered in the same chat", async () => {
  const r = run();
  r.api.push(incoming("Hello", { messageId: "abc" }));
  await until(() => r.api.sent().length === 1, "reply");
  assert.deepEqual(r.seen, [{
    provider: "whatsapp", conversationId: `whatsapp:${ALEX}`, messageId: "abc", senderId: ALEX, text: "Hello",
    timestamp: "2020-04-28T16:33:00.000Z", direction: "inbound", chatType: "dm",
  }]);
  assert.deepEqual(r.api.sent(), [[id(ALEX), "re: Hello"]]);
  await until(() => r.api.queue.length === 0, "delete");
  await r.stop();
});

test("group texts carry the real sender, per group, and a silent answer stays silent", async () => {
  const r = run({ relay: async (m) => (m.text.startsWith("Along") ? `hi ${m.senderId}` : null) });
  r.api.push(
    incoming("lol", { chatId: GROUP }), incoming("Along, hi", { chatId: GROUP }),
    incoming("Along, hi", { from: id(MAYA), chatId: GROUP }), incoming("Along, hi", { from: id(MAYA), chatId: GROUP_2, type: "quotedMessage" }),
  );
  await until(() => r.api.sent().length === 3 && r.seen.length === 4, "replies");
  assert.deepEqual(r.api.sent().map(String).sort(), [[GROUP, `hi ${ALEX}`], [GROUP, `hi ${MAYA}`], [GROUP_2, `hi ${MAYA}`]].map(String).sort());
  assert.deepEqual(new Set(r.seen.map((m) => `${m.chatType} ${m.conversationId}`)), new Set([`group whatsapp:${GROUP}`, `group whatsapp:${GROUP_2}`]));
  await r.stop();
});

test("an @lid sender is the same person, in the same conversation, as their number", async () => {
  const r = run();
  r.api.push(incoming("one", { from: id(MAYA) }), incoming("two", { from: MAYA_LID }), incoming("three", { from: MAYA_LID, chatId: GROUP }));
  await until(() => r.seen.length === 3, "texts");
  assert.deepEqual(r.seen.map((m) => m.senderId), [MAYA, MAYA, MAYA]);
  assert.deepEqual(r.seen.slice(0, 2).map((m) => m.conversationId), [`whatsapp:${MAYA}`, `whatsapp:${MAYA}`]);
  await until(() => r.api.sent().length === 3, "replies");
  assert.ok(r.api.sent().some(([chat]) => chat === MAYA_LID));
  assert.equal(r.api.count("checkWhatsapp"), 2, "one lookup per known person, none per text");
  await r.stop();
});

test("an @lid is matched from the group's member list, or by hand, and otherwise ignored once", async () => {
  const api = new FakeGreenApi();
  api.lids.clear();
  api.participants = [{ id: "777@lid", lid: "777@lid", phoneNumber: id(MAYA) }, { id: "888@lid", lid: "888@lid", phoneNumber: "" }];
  const r = run({ api, lids: new Map([["555@lid", ALEX]]) });
  api.push(
    incoming("from the list", { from: "777@lid", chatId: GROUP }), incoming("by hand", { from: "555@lid" }),
    incoming("hidden", { from: "888@lid", chatId: GROUP }), incoming("hidden again", { from: "888@lid", chatId: GROUP }),
  );
  await until(() => api.queue.length === 0, "queue");
  assert.deepEqual(r.seen.map((m) => [m.senderId, m.text]), [[MAYA, "from the list"], [ALEX, "by hand"]]);
  assert.equal(r.logs.filter((l) => l.includes("888@lid")).length, 1);
  assert.equal(api.calls.filter((c) => c.name === "checkWhatsapp" && c.body!.chatId === "888@lid").length, 1);
  await r.stop();
});

test("own messages, strangers, statuses, media and broken notifications are skipped and cleared", async () => {
  const r = run();
  r.api.push(
    incoming("mine", { from: id(OWN) }), incoming("mine by lid", { from: "999000@lid", chatId: GROUP }),
    incoming("typed on the phone", { webhook: "outgoingMessageReceived" }), incoming("sent by api", { webhook: "outgoingAPIMessageReceived" }),
    incoming("who dis", { from: id(STRANGER) }), incoming("status", { chatId: "status@broadcast" }), incoming("photo", { type: "imageMessage" }),
    incoming("   "), {}, { typeWebhook: "incomingMessageReceived", senderData: null, messageData: 4 },
    incoming("real one"),
  );
  await until(() => r.api.sent().length === 1 && r.api.queue.length === 0, "queue");
  assert.deepEqual(r.seen.map((m) => m.text), ["real one"]);
  await r.stop();
});

test("the same message delivered twice is answered once, even when deleting it fails", async () => {
  const r = run();
  r.api.answers.set("deleteNotification", [{ status: 502 }, { status: 502 }]);
  r.api.push(incoming("once", { messageId: "dup" }), incoming("once", { messageId: "dup" }));
  await until(() => r.api.queue.length === 0, "queue");
  assert.equal(r.seen.length, 1);
  assert.equal(r.api.sent().length, 1);
  await r.stop();
});

test("a text interrupted by a crash is answered after the restart, and an answered one is not repeated", async () => {
  const folder = mkdtempSync(join(tmpdir(), "along-whatsapp-"));
  const path = join(folder, "db.sqlite");
  try {
    const api = new FakeGreenApi();
    const first = run({ api, path, relay: async (m) => (m.text === "slow" ? new Promise(() => {}).then(() => "") : "ok") });
    api.push(incoming("quick", { messageId: "q" }), incoming("slow", { messageId: "s", from: id(MAYA) }));
    await until(() => api.queue.length === 0 && api.sent().length === 1, "first run");
    await first.crash();
    const second = run({ api, path });
    await until(() => api.sent().length === 2, "after restart");
    assert.deepEqual(second.seen.map((m) => m.text), ["slow"]);
    assert.deepEqual(api.sent()[1], [id(MAYA), "re: slow"]);
    api.push(incoming("quick", { messageId: "q" }));
    await until(() => api.queue.length === 0, "late copy");
    assert.equal(api.sent().length, 2);
    await second.stop();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("polling recovers from dropped connections, rate limits and a relinked phone", async () => {
  const api = new FakeGreenApi();
  api.states = ["notAuthorized", "authorized", "authorized", "starting", "authorized"];
  api.answers.set("receiveNotification", [{ throws: "ECONNRESET" }, { status: 429 }, { status: 502 }, {}, { status: 400, json: { message: `bad ${TOKEN}` } }]);
  const r = run({ api });
  await until(() => r.logs.some((l) => l.includes("scan the QR")), "not linked message");
  api.push({ typeWebhook: "stateInstanceChanged", stateInstance: "notAuthorized" }, incoming("still here"));
  await until(() => api.sent().length === 1, "reply after trouble");
  await r.stop();
});

test("an address that never answers says what to check", async () => {
  const api = new FakeGreenApi();
  api.answers.set("getWaSettings", [{ throws: "ETIMEDOUT" }, { throws: "ENOTFOUND" }]);
  const r = run({ api });
  await until(() => r.logs.includes("WhatsApp connected. Listening for texts."), "connected in the end");
  assert.equal(r.logs.filter((l) => /didn't answer.*GREEN_API_URL.*Wi-Fi/.test(l)).length, 2);
  await r.stop();
});

test("a send is repeated only when it certainly did not go out", async () => {
  for (const [answers, attempts] of [
    [[{ status: 429 }, { throws: "ENOTFOUND" }], 3], [[{ status: 502 }], 1], [[{ throws: "ECONNRESET" }], 1], [[{ status: 466 }], 1], [[{ status: 400 }], 1],
  ] as [Answer[], number][]) {
    const r = run();
    r.api.answers.set("sendMessage", [...answers]);
    r.api.push(incoming("hi"));
    await until(() => r.logs.some((l) => l.startsWith("Outbound reply")), "outcome");
    assert.equal(r.api.count("sendMessage"), attempts, JSON.stringify(answers));
    await r.stop();
  }
});

test("messages to other people go to their own chat, and never to an unlisted number", async () => {
  const r = run({ relay: async () => ({ text: "Sent", attachments: [], outbound: [{ toPhone: MAYA, text: "Alex says: hi" }, { toPhone: STRANGER, text: "spam" }] }) });
  r.api.push(incoming("tell maya hi"));
  await until(() => r.logs.some((l) => l.includes("Blocked")), "relays");
  await r.stop();
  assert.deepEqual(r.api.sent().slice(0, 2), [[id(ALEX), "Sent"], [id(MAYA), "Alex says: hi"]]);
  assert.ok(!JSON.stringify(r.api.calls).includes(STRANGER.slice(1)));
});

test("files go through the media address", async () => {
  const r = run({ relay: async () => ({ text: "Here", outbound: [], attachments: [{ id: "00000000-0000-4000-8000-000000000000", name: "report.pdf", mimeType: "application/pdf" }] }) });
  r.api.push(incoming("send it"));
  await until(() => r.api.count("sendFileByUpload") === 1, "file");
  await r.stop();
  assert.equal(r.api.calls.find((c) => c.name === "sendFileByUpload")!.host, "media.test");
  assert.ok(r.logs.includes("Outbound attachment accepted."));
});

function fakeOutbox(...messages: OutboxMessage[][]) {
  const reports: [number, string][] = [];
  const outbox: HarnessOutbox = { claimOutbox: async () => messages.shift() ?? [], reportOutbox: async (n, status) => { reports.push([n, status]); } };
  return { outbox, reports };
}

test("reminders go out with nobody texting first: to a person and into a group", async () => {
  const { outbox, reports } = fakeOutbox([
    { id: 1, text: "Reminder: call", toPhone: MAYA }, { id: 2, text: "Reminder from Maya: photo", toConversation: `whatsapp:${GROUP}` },
    { id: 3, text: "no", toPhone: STRANGER }, { id: 4, text: "no", toConversation: "imessage-chat" },
    { id: 5, text: "never seen", toConversation: `whatsapp:${GROUP_2}` },
    { id: 6, text: "ambiguous", toConversation: `whatsapp:${GROUP}`, toPhone: MAYA },
  ]);
  const r = run({ outbox });
  r.store.receipts.rememberGroup(`whatsapp:${GROUP}`, OWN);
  await until(() => reports.length === 6, "reports");
  assert.deepEqual(r.api.sent(), [[id(MAYA), "Reminder: call"], [GROUP, "Reminder from Maya: photo"]]);
  assert.deepEqual(reports, [[1, "accepted"], [2, "accepted"], [3, "failed"], [4, "failed"], [5, "failed"], [6, "failed"]]);
  await r.stop();
});

test("a reminder offered twice is sent once; one that never left is offered again", async () => {
  const one = { id: 1, text: "Reminder: call", toPhone: MAYA }, two = { id: 2, text: "Reminder: eat", toPhone: MAYA };
  const { outbox, reports } = fakeOutbox([one], [one], [two], [two]);
  const api = new FakeGreenApi();
  const limited = { status: 429 };
  api.answers.set("sendMessage", [{ json: { idMessage: "a" } }, limited, limited, limited]);
  const r = run({ api, outbox });
  await until(() => reports.length === 4, "reports");
  assert.deepEqual(reports, [[1, "accepted"], [1, "accepted"], [2, "retry"], [2, "accepted"]]);
  assert.equal(api.sent().filter(([, text]) => text === "Reminder: call").length, 1);
  await r.stop();
});

test("setup problems stop with a plain explanation", async () => {
  const cases: [(api: FakeGreenApi) => void, RegExp][] = [
    [(api) => { api.answers.set("getWaSettings", [{ status: 401 }]); }, /rejected the credentials/],
    [(api) => { api.settings.webhookUrl = "https://elsewhere.example"; }, /Clear the webhook URL/],
  ];
  for (const [arrange, message] of cases) {
    const api = new FakeGreenApi();
    arrange(api);
    const r = run({ api });
    await assert.rejects(r.running, (error: Error) => error instanceof WhatsAppConnectionError && message.test(error.message) && !error.message.includes(TOKEN));
    await r.stop();
  }
});

test("incoming messages are switched on once when the instance has them off", async () => {
  const api = new FakeGreenApi();
  api.settings = { webhookUrl: "", incomingWebhook: "no", stateWebhook: "no" };
  const r = run({ api });
  api.push({ typeWebhook: "stateInstanceChanged", stateInstance: "starting" }, incoming("hi"));
  await until(() => api.sent().length === 1, "reply");
  assert.deepEqual(api.calls.filter((c) => c.name === "setSettings").map((c) => c.body), [{ incomingWebhook: "yes", stateWebhook: "yes" }]);
  await r.stop();
});

test("tagging Along's own number reads as its name", async () => {
  const r = run();
  r.api.push(incoming(`@${OWN.slice(1)} who works friday`, { chatId: GROUP }), incoming("@999000 hello", { chatId: GROUP }), incoming(`@${OWN.slice(1)}5 no`, { chatId: GROUP }));
  await until(() => r.seen.length === 3, "texts");
  assert.deepEqual(r.seen.map((m) => m.text), ["@along who works friday", "@along hello", `@${OWN.slice(1)}5 no`]);
  await r.stop();
});

test("errors never carry the token or the address", async () => {
  const api = new FakeGreenApi();
  api.answers.set("sendMessage", [{ throws: "ECONNRESET" }, { status: 500, json: { url: TOKEN } }]);
  const client = new GreenApiClient(CREDENTIALS, api.fetch);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(client.sendText("x", "y"), (error: GreenApiError) => error.kind === "unclear" && error.cause === undefined && !`${error.stack}${error.message}`.includes(TOKEN));
  }
});

test("phone ids and settings are read strictly", () => {
  assert.equal(phoneFromWhatsAppId("79001234567@c.us"), "+79001234567");
  assert.equal(phoneFromWhatsAppId(79001234567), "+79001234567");
  for (const other of ["155508384256027@lid", GROUP, "", null, "x@c.us"]) assert.equal(phoneFromWhatsAppId(other), undefined);
  const env = { GREEN_API_URL: "https://7103.api.greenapi.com/", GREEN_API_INSTANCE_ID: "7103000000", GREEN_API_TOKEN: TOKEN, ALLOWED_PHONE_NUMBERS: `${ALEX},${MAYA}`, WHATSAPP_LIDS: `1@lid=${ALEX}` };
  const config = readWhatsAppConfig(env);
  assert.equal(config.credentials.mediaUrl, "https://7103.media.greenapi.com");
  assert.equal(readWhatsAppConfig({ ...env, GREEN_API_URL: "https://api.green-api.com" }).credentials.mediaUrl, "https://media.green-api.com");
  assert.equal(config.lids.get("1@lid"), ALEX);
  for (const broken of [{ GREEN_API_TOKEN: "" }, { GREEN_API_URL: "http://api.green-api.com" }, { GREEN_API_INSTANCE_ID: "abc" }, { ALLOWED_PHONE_NUMBERS: "4155550901" }, { WHATSAPP_LIDS: "nope" }]) {
    assert.throws(() => readWhatsAppConfig({ ...env, ...broken }), (error: Error) => error instanceof ConfigError && !error.message.includes(TOKEN));
  }
});

test("the relay marks WhatsApp texts and speaks to the outbox with the channel key", async () => {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const relay = new HttpHarnessRelay("http://h", "key", (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify({ reply: "ok", messages: [{ id: 1, text: "x", toPhone: MAYA }, { id: "bad" }] }));
  }) as unknown as typeof fetch, undefined, "harness", "biz");
  const { signal } = new AbortController();
  const message = { provider: "whatsapp", conversationId: "c", messageId: "m", senderId: ALEX, text: "t", timestamp: "2026-11-21T17:00:00.000Z", direction: "inbound" as const };
  await relay.relay(message, signal);
  await relay.relay({ ...message, provider: "imessage" }, signal);
  assert.deepEqual(calls.map((c) => c.body.channel), ["whatsapp", undefined]);
  assert.deepEqual(await relay.claimOutbox(signal), [{ id: 1, text: "x", toPhone: MAYA }]);
  await relay.reportOutbox(1, "accepted", signal);
  assert.equal(calls.at(-1)!.url, "http://h/api/channels/imessage/outbox/1/result");
  assert.equal(calls.at(-1)!.headers.authorization, "Bearer key");
  assert.equal(calls.at(-1)!.headers["x-along-business-token"], "biz");
});

test("an out-of-range date or malformed address cannot poison the polling queue", () => {
  assert.equal(readTextNotification({ ...incoming("x"), timestamp: 1e100 }), undefined);
  assert.equal(readTextNotification(incoming("x", { chatId: "bogus@g.us" })), undefined);
  assert.equal(readTextNotification(incoming("x", { chatId: "bogus@lid" })), undefined);
  assert.equal(readTextNotification(incoming("x", { messageId: " " })), undefined);
});

test("a direct chat must belong to its sender, including aliases for the same number", async (t) => {
  const r = run();
  t.after(r.stop);
  r.api.push(
    incoming("wrong number", { chatId: id(STRANGER) }), incoming("wrong tester", { chatId: MAYA_LID }),
    incoming("right tester", { from: id(MAYA), chatId: MAYA_LID }),
    incoming("same receipt", { from: id(MAYA), messageId: "shared" }),
    incoming("same receipt", { from: MAYA_LID, messageId: "shared" }),
  );
  await until(() => r.api.queue.length === 0, "queue");
  assert.deepEqual(r.seen.map((m) => m.text), ["right tester", "same receipt"]);
  assert.deepEqual(r.api.sent().map(([chat]) => chat), [MAYA_LID, id(MAYA)]);
});

test("group mentions and quoted answers to the bot are addressed without rewriting direct messages or quotes", async (t) => {
  const r = run();
  t.after(r.stop);
  const quoted = incoming("what about tomorrow?", { type: "quotedMessage", chatId: GROUP });
  r.api.push(
    incoming("what time? @999000", { chatId: GROUP }),
    incoming("send to me@999000.com", { chatId: GROUP }),
    incoming("say @999000"),
    { ...quoted, messageData: { ...quoted.messageData, extendedTextMessageData: { text: "what about tomorrow?", stanzaId: "q", participant: id(OWN) } } },
  );
  await until(() => r.api.queue.length === 0, "queue");
  assert.deepEqual(r.seen.map((m) => m.text), ["@along what time?", "send to me@999000.com", "say @999000", "@along what about tomorrow?"]);
});

test("a hidden DM identity can later be verified in a group without repeating paid lookups", async (t) => {
  const api = new FakeGreenApi();
  api.lids.clear();
  api.participants = [{ id: MAYA_LID, phoneNumber: id(MAYA) }];
  const r = run({ api, lids: new Map([["111@lid", ALEX]]) });
  t.after(r.stop);
  api.push(incoming("hidden", { from: MAYA_LID }), incoming("visible", { from: MAYA_LID, chatId: GROUP }), incoming("again", { from: MAYA_LID }));
  await until(() => api.queue.length === 0, "queue");
  assert.deepEqual(r.seen.map((m) => [m.senderId, m.text]), [[MAYA, "visible"], [MAYA, "again"]]);
  assert.equal(api.count("getGroupData"), 1);
  assert.equal(api.count("checkWhatsapp"), 2, "skip the manual contact and don't look up the same unknown @lid twice");
});

test("provider error placeholders never become team instructions or group chatter", async (t) => {
  const r = run();
  t.after(r.stop);
  r.api.push(incoming("{{SWE001}}"), incoming("{{SWE003}}", { chatId: GROUP }));
  await until(() => r.api.queue.length === 0, "queue");
  assert.deepEqual(r.seen, []);
  assert.equal(r.api.sent().length, 1);
  assert.equal(r.api.sent()[0][0], id(ALEX));
  assert.match(String(r.api.sent()[0][1]), /read.*again/i);
});

test("recovery rechecks the allowlist and retains unfinished inbox entries and send receipts across extended downtime", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "along-delayed-wa-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "db.sqlite");
  const store = new WhatsAppStore(path);
  for (const phone of [MAYA, STRANGER]) {
    store.accept({ chatId: id(phone), message: {
      provider: "whatsapp", messageId: "delayed", conversationId: `whatsapp:${phone}`, senderId: phone, chatType: "dm",
      direction: "inbound", text: "queued", timestamp: new Date().toISOString(),
    } });
  }
  store.close();
  const aging = new DatabaseSync(path);
  aging.exec(`
    UPDATE whatsapp_inbox SET received_at = '2020-01-01T00:00:00Z';
    CREATE TABLE whatsapp_outbox (id INTEGER PRIMARY KEY, result TEXT, started_at TEXT NOT NULL) STRICT;
    INSERT INTO whatsapp_outbox VALUES (2, 'accepted', '2020-01-01T00:00:00Z'), (3, NULL, '2020-01-01T00:00:00Z');
  `);
  aging.close();
  const { outbox, reports } = fakeOutbox([{ id: 2, toPhone: MAYA, text: "already sent" }, { id: 3, toPhone: ALEX, text: "may have sent" }]);
  const r = run({ path, outbox });
  t.after(r.stop);
  await until(() => reports.length === 2 && r.store.unfinished().length === 0, "settled");
  assert.deepEqual(r.seen.map((m) => m.senderId), [MAYA]);
  assert.deepEqual(reports, [[2, "accepted"], [3, "uncertain"]]);
  assert.deepEqual(r.api.sent(), [[id(MAYA), "re: queued"]]);
});

const DELIVERY_A = "11111111-1111-4111-8111-111111111111";
const DELIVERY_B = "22222222-2222-4222-8222-222222222222";

test("outbox keeps the delivery identity and attempt separate, including after a harness reset", async (t) => {
  const one = { id: 1, toPhone: MAYA, text: "one", deliveryId: DELIVERY_A, attempt: 1 };
  const again = { ...one, attempt: 2 };
  const afterReset = { ...one, text: "two", deliveryId: DELIVERY_B };
  const batches = [[one], [again], [afterReset]];
  const results: unknown[] = [];
  const relay = new HttpHarnessRelay("http://h", "key", async (url, init) => {
    if (String(url).endsWith("/claim")) return Response.json({ messages: batches.shift() ?? [] });
    results.push(JSON.parse(String(init!.body)));
    return Response.json({});
  });
  const r = run({ outbox: relay });
  t.after(r.stop);
  await until(() => results.length === 3, "three reports");
  assert.deepEqual(results, [one, again, afterReset].map(({ attempt, deliveryId }) => ({ status: "accepted", attempt, deliveryId })));
  assert.deepEqual(r.api.sent(), [[id(MAYA), "one"], [id(MAYA), "two"]]);
});

test("a lost result report cannot block the other messages in a batch, or cause redelivery", async (t) => {
  const one = { id: 1, toPhone: MAYA, text: "one" };
  const two = { id: 2, toPhone: ALEX, text: "two" };
  const batches = [[one, two], [one]];
  const reports: number[] = [];
  const r = run({ outbox: {
    claimOutbox: async () => batches.shift() ?? [],
    reportOutbox: async (id) => { reports.push(id); if (reports.length === 1) throw new Error("outage"); },
  } });
  t.after(r.stop);
  await until(() => batches.length === 0 && reports.length >= 2, "second claim");
  assert.deepEqual(reports, [1, 2, 1]);
  assert.deepEqual(r.api.sent(), [[id(MAYA), "one"], [id(ALEX), "two"]]);
});

test("never starts a send after shutdown while waiting for a claim", async (t) => {
  const claim = Promise.withResolvers<OutboxMessage[]>();
  const started = Promise.withResolvers<void>();
  const r = run({ outbox: {
    claimOutbox: async () => { started.resolve(); return claim.promise; },
    reportOutbox: async () => {},
  } });
  t.after(r.stop);
  await started.promise;
  const stopped = r.crash();
  claim.resolve([{ id: 1, toPhone: MAYA, text: "cancelled" }]);
  await stopped;
  assert.deepEqual(r.api.sent(), []);
});

test("reenables notifications after a failed setup, and drops events from a different instance or linked number", async (t) => {
  const api = new FakeGreenApi();
  api.settings.incomingWebhook = "no";
  api.answers.set("setSettings", [{ json: { saveSettings: false } }]);
  api.push(
    { ...incoming("other account"), instanceData: { idInstance: 7103000001, wid: id(OWN) } },
    { ...incoming("other number"), instanceData: { idInstance: 7103000000, wid: id(STRANGER) } },
    incoming("actual message"),
  );
  const r = run({ api });
  t.after(r.stop);
  await until(() => api.queue.length === 0, "queue");
  assert.equal(api.count("setSettings"), 2);
  assert.deepEqual(r.seen.map((m) => m.text), ["actual message"]);
});

test("CheckWhatsapp confirms the requested alias and rejects conflicting address matches", async () => {
  const api = new FakeGreenApi();
  api.answers.set("checkWhatsapp", [
    { json: { existsWhatsapp: true, chatId: MAYA_LID, phoneNumber: `[${id(MAYA)}]` } },
    { json: { existsWhatsapp: false, chatId: MAYA_LID, phoneNumber: id(MAYA) } },
    { json: { existsWhatsapp: true, chatId: "123@lid", phoneNumber: id(MAYA) } },
    { json: { existsWhatsapp: true, chatId: MAYA_LID, phoneNumber: id(STRANGER) } },
  ]);
  const client = new GreenApiClient(CREDENTIALS, api.fetch);
  const { signal } = new AbortController();
  assert.deepEqual(await client.lookUp(MAYA_LID, signal), { lid: MAYA_LID, phone: MAYA });
  assert.deepEqual(await client.lookUp(MAYA_LID, signal), {});
  assert.deepEqual(await client.lookUp(MAYA_LID, signal), {});
  assert.deepEqual(await client.lookUp(id(MAYA), signal), {});
});

test("a busy WhatsApp turn gets one final receipt lookup before the next text is processed", async t => {
  let attempts = 0;
  const r = run({ relay: async m => {
    if (++attempts === 1) throw new TurnPendingError();
    return "done " + m.text;
  } });
  t.after(() => r.stop());
  r.api.push(incoming("first"), incoming("second"));
  await until(() => r.api.sent().some(([, text]) => text === "done second") && r.api.queue.length === 0, "second answer");
  assert.deepEqual(r.seen.map(m => m.text), ["first", "first", "second"]);
  assert.deepEqual(r.seen[0], r.seen[1]);
  assert.deepEqual(r.api.sent(), [[id(ALEX), "done first"], [id(ALEX), "done second"]]);
  await until(() => !r.store.unfinished().length, "completed receipts");
});

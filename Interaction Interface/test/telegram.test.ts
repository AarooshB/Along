import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { readTelegramConfig } from "../src/config.ts";
import { InteractionEngine } from "../src/engine.ts";
import { HttpHarnessRelay, type HarnessOutbox, type OutboxMessage } from "../src/harness.ts";
import type { IncomingMessage, NormalizedMessage } from "../src/messaging.ts";
import { ConversationStore } from "../src/store.ts";
import { TelegramApi, TelegramError, type TelegramTransport, type TelegramUpdate } from "../src/telegramApi.ts";
import { readTelegramMessage, TelegramMessagingProvider } from "../src/telegram.ts";

const token = "123:fake-test-token-no-credentials";
const env = {
  TELEGRAM_BOT_TOKEN: token, TELEGRAM_CONTACTS: "411=crunch-manager, 422=crunch-employee, 433=crunch-tutor/ct-t2",
  TELEGRAM_GROUP_IDS: "-200,-100500", HARNESS_API_KEY: "fixture",
};
const config = readTelegramConfig(env);
const bot = { id: "123", username: "AlongWork_bot", seesGroups: true, connectedAt: 1777147100_000 };
const dm = { date: 1777147200, message_id: 5, chat: { type: "private", id: 411 }, from: { id: 411, is_bot: false }, text: "hello!" };
const group = {
  ...dm, chat: { type: "supergroup", id: -200, is_forum: true },
  message_thread_id: 13, is_topic_message: true, text: "Hey @AlongWork_bot, can you help?",
};
const read = (message: unknown) => readTelegramMessage(message, bot, config);
const api = (overrides: Partial<TelegramTransport> = {}): TelegramTransport => ({
  connect: async () => bot,
  updates: async (_offset, signal, catchingUp) => { if (!catchingUp) await wait(3000, undefined, { signal }); return []; },
  send: async () => ({ id: "717", date: new Date().toISOString() }),
  ...overrides,
});

test("Telegram configuration rejects missing keys, duplicate staff, aliases and public destinations", () => {
  assert.equal(config.contacts.get("411"), "crunch-manager");
  assert.equal(readTelegramConfig({ ...env, TELEGRAM_GROUP_IDS: "" }).groupIds.size, 0);
  for (const bad of [
    { TELEGRAM_BOT_TOKEN: "abc" }, { TELEGRAM_BOT_TOKEN: "123:abc/../../path" }, { HARNESS_API_KEY: "" },
    { TELEGRAM_CONTACTS: "" }, { TELEGRAM_CONTACTS: "411=a,411=b" }, { TELEGRAM_CONTACTS: "411=a,422=a" },
    { TELEGRAM_CONTACTS: "123=a" }, { TELEGRAM_CONTACTS: "@alex=a" }, { TELEGRAM_GROUP_IDS: "200" },
  ]) assert.throws(() => readTelegramConfig({ ...env, ...bad }));
});

test("only approved staff in approved chats can address the bot, independent of displayed identity", () => {
  assert.deepEqual(read(dm)?.message, {
    senderId: "tg:411", direction: "inbound", text: "hello!", provider: "telegram", timestamp: new Date(dm.date * 1000).toISOString(),
    conversationId: "telegram:123:411", messageId: "411:5", chatType: "dm",
  });
  for (const msg of [
    { ...dm, from: { id: 422 } }, { ...dm, from: { id: 411, is_bot: true } },
    { ...dm, from: { id: 900, first_name: "Alex", username: "crunch-manager" } },
    { ...group, from: { id: 999 } }, { ...group, sender_chat: group.chat }, { ...group, forward_origin: {} },
    { ...dm, guest_query_id: "guest" }, { ...group, sender_business_bot: { id: 456 } },
    { ...dm, ephemeral_message_id: 2 }, { ...dm, is_from_offline: true },
    { ...group, via_bot: {} }, { ...group, chat: { type: "channel", id: -200 } },
    { ...group, chat: { type: "supergroup", is_direct_messages: true, id: -200 } },
    { ...group, direct_messages_topic: { topic_id: 1 } },
    { ...group, chat: { type: "group", id: -201 } }, { ...group, message_thread_id: undefined },
    { ...group, text: "/remind@SomeoneElse us in 5 min to close" }, { ...group, text: "   " }, null,
  ]) assert.equal(read(msg), undefined);
});

test("Bot API aliases work for a group mention and a private /stop without matching another bot", async () => {
  const client = new TelegramApi(token, async (url) => Response.json({ ok: true,
    result: String(url).endsWith("getMe")
      ? { id: 123, is_bot: true, username: bot.username, active_usernames: [bot.username, "OtherAlong", "invalid.*"] }
      : { url: "" },
  }));
  const registered = await client.connect(new AbortController().signal);
  const parse = (item: object) => readTelegramMessage(item, registered, config)?.message.text;
  assert.equal(parse({ ...group, text: "hey @OtherAlong, what's open?" }), "hey @along, what's open?");
  assert.equal(parse({ ...dm, text: "/stop@otheralong" }), "/stop");
  assert.equal(parse({ ...group, text: "/tasks@OtherAlongTest" }), undefined);
  assert.equal(parse({ ...group, text: "hey @invalid_other" }), "hey @invalid_other");
});

test("bot mentions, Telegram commands, replies and ordinary room questions stay in their topic", () => {
  assert.equal(read(group)?.message.conversationId, "telegram:123:-200:topic:13");
  const text = (text: string, extra = {}) => read({ ...group, text, ...extra })?.message.text;
  assert.equal(text("what time do we open?"), "what time do we open?");
  assert.equal(text("/along@AlongWork_bot close ticket #7"), "@along close ticket #7");
  assert.equal(text("/remind us in 30 minutes to close"), "@along remind us in 30 minutes to close");
  assert.equal(text("is this ok?", { reply_to_message: { from: { id: 123 } } }), "@along is this ok?");
  assert.equal(text("is this ok?", { reply_to_message: { from: { id: 999 } } }), "is this ok?");
  assert.equal(text("thanks @aLONGwork_Bot"), "thanks @along");
  assert.equal(text("thanks @AlongWork_bot_2"), "thanks @AlongWork_bot_2");
  assert.equal(read({ ...group, is_topic_message: false, chat: { type: "supergroup", id: -200 } })?.topicId, undefined);
  assert.equal(read({ ...dm, text: "/start invite-ignored" })?.message.text, "/start");
});

test("HTTP calls never leak the token or enable paid broadcasts, and refuse to displace a webhook", async () => {
  const bodies: object[] = [];
  const stub = new TelegramApi(token, async (url, options) => {
    assert.equal(options?.redirect, "error");
    assert.ok(String(url).startsWith("https://api.telegram.org/bot" + token + "/"));
    bodies.push(JSON.parse(String(options?.body)));
    if (String(url).endsWith("getMe")) return Response.json({ ok: true, result: { ...bot, id: 123, is_bot: true } });
    if (String(url).endsWith("getWebhookInfo")) return Response.json({ ok: true, result: { url: "https://example.test" } });
    if (String(url).endsWith("getUpdates")) return Response.json({ ok: true, result: [] });
    return Response.json({ ok: true, result: { message_id: 3, chat: { id: -200 }, message_thread_id: 13, date: dm.date } });
  });
  const signal = new AbortController().signal;
  await assert.rejects(stub.connect(signal), /webhook/);
  await stub.updates(1234, signal, true);
  await stub.updates(1234, signal);
  await stub.send({ chatId: "-200", topicId: 13 }, "hello <b>plain text</b>", signal);
  assert.deepEqual(bodies.slice(-3), [
    { offset: 1234, timeout: 1, limit: 50, allowed_updates: ["message", "my_chat_member"] },
    { offset: 1234, timeout: 25, limit: 50, allowed_updates: ["message", "my_chat_member"] },
    { chat_id: "-200", message_thread_id: 13, text: "hello <b>plain text</b>", link_preview_options: { is_disabled: true } },
  ]);
  const failed = new TelegramApi(token, async (url) => { throw new Error(String(url)); });
  await assert.rejects(failed.connect(signal), (error: TelegramError) => error.code === 0 && !String(error).includes(token));
});

test("inbound and outbox transport use the Telegram route, with no fallback to phone delivery", async () => {
  const requests: object[] = [];
  const claim = (id: number) => ({ id, attempt: 1, deliveryId: "00000000-0000-4000-8000-00000000000" + id });
  const relay = new HttpHarnessRelay("http://localhost:3001", "test", async (_url, request) => {
    requests.push(JSON.parse(String(request?.body)));
    return Response.json(requests.length === 1 ? { reply: "ok" } : { messages: [
      { ...claim(1), channel: "telegram", toTelegramUserId: "411", text: "open" },
      { ...claim(2), channel: "telegram", toPhone: "+14155550123", text: "not a user id" },
      { ...claim(3), channel: "telegram", toTelegramUserId: "411", toConversation: "tg", text: "ambiguous" },
      { ...claim(4), channel: "whatsapp", toPhone: "+14155550123", text: "wrong channel" },
      { id: 5, channel: "telegram", toTelegramUserId: "411", text: "missing receipt" },
    ] });
  });
  const signal = new AbortController().signal;
  await relay.relay(read(group)!.message, signal);
  const messages = await relay.claimOutbox(signal, "telegram");
  assert.equal((requests[0] as { channel: string }).channel, "telegram");
  assert.deepEqual(requests[1], { channel: "telegram" });
  assert.deepEqual(messages, [
    { ...claim(1), text: "open", toTelegramUserId: "411" },
    { ...claim(2), text: "not a user id" }, { ...claim(3), text: "ambiguous" },
  ]);
});

test("polling durably queues before advancing offsets and never processes an old update as a new employee", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "along-tg-inbox-"));
  const path = join(dir, "bot.db");
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const first = new ConversationStore(path);
  const inbox = first.telegramInbox();
  assert.ok(inbox.accept(bot.id, 90, read(dm)));
  assert.ok(inbox.accept(bot.id, 91, read({ ...group, from: { id: 422, is_bot: false } })));
  assert.equal(inbox.accept(bot.id, 91, read(group)), false);
  first.close();

  const second = new ConversationStore(path);
  t.after(() => second.close());
  const resumed = second.telegramInbox(), control = new AbortController();
  const delivered: string[] = [], offsets: (number | undefined)[] = [];
  const provider = new TelegramMessagingProvider(api({ updates: async (offset) => {
    offsets.push(offset);
    if (offsets.length > 1) control.abort();
    return [];
  } }), resumed, { ...config, contacts: new Map([["411", "reassigned"], ["422", "crunch-employee"]]) }, () => {});
  provider.onMessage((item) => { delivered.push(item.message.senderId); item.done?.(); control.abort(); });
  await provider.start(control.signal);
  assert.deepEqual(offsets, [92]);
  assert.deepEqual(delivered, ["tg:422"]);
  assert.deepEqual(resumed.unfinished(), []);
  assert.equal(resumed.subscribed("411", "reassigned"), false);
});

test("proactive deliveries require a known DM or an observed permitted topic and honor /stop", { timeout: 3500 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const topic = read(group)!.message.conversationId;
  inbox.accept(bot.id, 1, read(dm));
  inbox.accept(bot.id, 2, read(group));
  inbox.accept(bot.id, 3, read({ ...dm, from: { id: 422, is_bot: false }, chat: { type: "private", id: 422 }, text: "/stop" }));
  const destinations = [
    { toTelegramUserId: "411" }, { toTelegramUserId: "422" }, { toTelegramUserId: "433" }, { toTelegramUserId: "999" },
    { toConversation: topic }, { toConversation: topic + "3" }, { toConversation: "telegram:987:-200:topic:13" },
    { toConversation: "telegram:123:411" }, { toConversation: "telegram:123:-100500" },
    { toPhone: "+14155550123" }, { toTelegramUserId: "411", toConversation: topic },
  ];
  const seen: string[] = [], sent: object[] = [];
  const outbox: HarnessOutbox = {
    claimOutbox: async (_signal, channel) => {
      assert.equal(channel, "telegram");
      return destinations.map((v, i) => ({ ...v, id: i + 1, text: "go" }));
    },
    reportOutbox: async (_id, status) => {
      seen.push(status);
      if (seen.length === destinations.length) control.abort();
    },
  };
  const provider = new TelegramMessagingProvider(api({
    send: async (target) => {
      sent.push(target);
      return { id: "10", date: "" };
    },
  }), inbox, { ...config, outbox, outboxEveryMs: 1 }, () => {});
  provider.onMessage((item) => item.done?.());
  await provider.start(control.signal);
  assert.deepEqual(seen, destinations.map((_, i) => i === 0 || i === 4 ? "accepted" : "failed"));
  assert.deepEqual(sent, [{ chatId: "411" }, { chatId: "-200", topicId: 13 }]);
  const pause = { ...dm, message_id: 11, text: "/stop" };
  inbox.accept(bot.id, 5, read(pause));
  inbox.accept(bot.id, 6, read({ ...dm, message_id: 12 }));
  assert.equal(inbox.subscribed("411", "crunch-manager"), false);
  inbox.accept(bot.id, 7, read({ ...dm, message_id: 13, text: "/start" }));
  assert.equal(inbox.subscribed("411", "crunch-manager"), true);
});

test("a lost delivery report or ambiguous network response never duplicates a Telegram send", { timeout: 3000 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  inbox.accept(bot.id, 1, read(dm));
  inbox.accept(bot.id, 2, read({ ...dm, from: { id: 422, is_bot: false }, chat: { type: "private", id: 422 } }));
  const seen: string[] = [], sent: string[] = [];
  let round = 0;
  const outbox: HarnessOutbox = {
    claimOutbox: async () => {
      round++;
      return ["success", "uncertain", "rate", "blocked"].map((text, id): OutboxMessage => ({
        id: id + 1, attempt: round, text, toTelegramUserId: text === "blocked" ? "422" : "411", deliveryId: "tg-delivery-" + text,
      }));
    },
    reportOutbox: async (_id, status, _signal, attempt) => {
      seen.push(status + ":" + attempt);
      if (seen.length === 8) control.abort();
      if (attempt === 1) throw new Error("offline");
    },
  };
  const provider = new TelegramMessagingProvider(api({ send: async (_target, text) => {
    sent.push(String(text));
    if (text === "uncertain") throw new TelegramError(0);
    if (text === "rate" && round === 1) throw new TelegramError(429);
    if (text === "blocked") throw new TelegramError(403);
    return { id: "99", date: "" };
  } }), inbox, { ...config, outbox, outboxEveryMs: 1 }, () => {});
  provider.onMessage((item) => item.done?.());
  await provider.start(control.signal);
  assert.deepEqual(sent, ["success", "uncertain", "rate", "blocked", "rate"]);
  assert.equal(inbox.subscribed("422", "crunch-employee"), false);
  assert.equal(inbox.subscribed("411", "crunch-manager"), true);
  assert.deepEqual(seen, ["accepted:1", "uncertain:1", "retry:1", "failed:1", "accepted:2", "uncertain:2", "accepted:2", "failed:2"]);
});

test("live polling routes only unique staff messages, keeps topics separate and erases recovered bodies", { timeout: 3000 }, async (t) => {
  const store = new ConversationStore(":memory:", { keepContext: false });
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const messages: NormalizedMessage[] = [], seen: object[] = [];
  const engine = new InteractionEngine(store, { mode: "harness", harness: {
    relay: async (message) => { messages.push(message); return message.text === "hello!" ? null : "Noted"; },
  } }, () => {});
  const updates: TelegramUpdate[] = [
    { update_id: 1, message: dm }, { update_id: 2, message: group }, { update_id: 3, message: group },
    { update_id: 4, message: { ...group, message_id: 6, message_thread_id: 18 } },
    { update_id: 5, message: { ...group, from: { id: 908, is_bot: false } } }, { update_id: 6 },
  ];
  const provider = new TelegramMessagingProvider(api({
    updates: async (offset) => {
      if (!offset) return updates;
      await engine.drain();
      control.abort();
      return [];
    },
    send: async (target, text) => { seen.push([target.chatId, target.topicId, text]); return { id: "6", date: new Date().toISOString() }; },
  }), inbox, config, () => {});
  provider.onMessage((item: IncomingMessage) => engine.receive(item));
  await provider.start(control.signal);
  assert.deepEqual(seen, [["-200", 13, "Noted"], ["-200", 18, "Noted"]]);
  assert.equal(inbox.offset(), 7);
  assert.equal(messages.length, 3);
  assert.deepEqual(inbox.unfinished(), []);
  for (const m of messages) assert.deepEqual(store.recentContext(m.provider, m.conversationId), []);
});

for (const { scenario, recurring, removed, result } of [
  { scenario: "stop cancels a one-time message", recurring: false, removed: false, result: "failed" },
  { scenario: "stop skips a recurring occurrence", recurring: true, removed: false, result: "paused" },
  { scenario: "unlinking fails a recurring occurrence", recurring: true, removed: true, result: "failed" },
]) test(`${scenario} during a Telegram rate limit`, { timeout: 5000 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const contacts = new Map(config.contacts);
  inbox.accept(bot.id, 1, read(dm));
  const reports: string[] = [];
  const outbox: HarnessOutbox = {
    claimOutbox: async () => [{
      id: 1, text: "bring keys", toTelegramUserId: "411", scheduledAt: new Date(dm.date * 1000).toISOString(),
      ...(recurring ? { recurring: true } : {}),
    }],
    reportOutbox: async (_id, status) => { reports.push(status); control.abort(); },
  };
  let posts = 0;
  const transport = new TelegramApi(token, async () => {
    posts++;
    if (removed) contacts.delete("411");
    else inbox.accept(bot.id, 2, read({ ...dm, message_id: 6, text: "/stop" }));
    return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, { status: 429 });
  });
  const provider = new TelegramMessagingProvider(api({ send: transport.send.bind(transport) }), inbox, {
    ...config, contacts, outbox, outboxEveryMs: 1,
  }, () => {});
  provider.onMessage((item) => item.done?.());
  await provider.start(control.signal);
  assert.equal(posts, 1);
  assert.deepEqual(reports, [result]);
});

test("open demo accepts unknown DMs and arbitrary groups without staff access", async () => {
  const cfg = readTelegramConfig({ ...env, TELEGRAM_CONTACTS: "", TELEGRAM_GROUP_IDS: "", TELEGRAM_OPEN_DEMO: "true" });
  assert.equal(cfg.openDemo, true);
  const store = new ConversationStore(":memory:", { keepContext: false });
  const stop = new AbortController();
  let staff = 0;
  const replies: string[] = [];
  const other = { ...group, chat: { type: "group", id: -987 }, text: "/along@AlongWork_bot help me" };
  const messages = [dm, other, { ...dm, text: "/id", message_id: 99 }, { ...other, text: "ordinary chatter" }, { ...dm, from: { id: 411, is_bot: true } }];
  const provider = new TelegramMessagingProvider(api({
    updates: async (offset, signal) => {
      if (offset) await wait(2000, undefined, { signal });
      return messages.map((message, i) => ({ update_id: i + 1, message }));
    },
    send: async (target, content) => {
      replies.push(target.chatId);
      if (replies.length === 3) { assert.equal(content, "Your Telegram user ID is 411."); stop.abort(); }
      return { id: "78", date: new Date().toISOString() };
    },
  }), store.telegramInbox(), { ...cfg, guest: { generate: async turns => "turns " + turns.length } }, () => {});
  provider.onMessage(() => { staff++; });
  try {
    await provider.start(AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]));
    assert.deepEqual(replies, ["411", "-987", "411"]);
    assert.equal(stop.signal.aborted, true);
    assert.equal(staff, 0);
  } finally { store.close(); }
});

test("linked names come from the verified private Telegram ID", async () => {
  const resolve = (id: number, type: string) => new TelegramApi(token, async () =>
    Response.json({ ok: true, result: { id, type, first_name: "June", last_name: "Park" } }))
    .displayName("411", AbortSignal.timeout(500));
  assert.equal(await resolve(411, "private"), "June Park");
  await assert.rejects(resolve(412, "private"));
  await assert.rejects(resolve(411, "group"));
});

test("manager enables a staff group without IDs, survives restart, then disconnects", { timeout: 3000 }, async t => {
  const store = new ConversationStore(":memory:", { keepContext: false });
  t.after(() => store.close());
  const inbox = store.telegramInbox(), replies: string[] = [], received: string[] = [];
  const engine = new InteractionEngine(store, { mode: "harness", harness: {
    relay: async msg => { received.push(msg.text); return null; },
  } }, () => {});
  let next = 0;
  async function poll(...lines: [number, string][]) {
    const control = new AbortController();
    const provider = new TelegramMessagingProvider(api({
      updates: async () => {
        if (!lines.length) { await engine.drain(); control.abort(); return []; }
        return lines.splice(0).map(([id, text]) => ({ update_id: ++next, message: {
          ...group, date: Math.floor(Date.now()/1000), message_id: next, from: { id, is_bot: false }, text,
        } }));
      },
      send: async (to, text) => { assert.equal(to.topicId, 13); replies.push(String(text)); return { id: "6", date: new Date().toISOString() }; },
    }), inbox, { ...config, groupIds: new Set(), team: { telegramTeam: async () => ({ contacts: [], reply: "" }) } }, () => {});
    provider.onMessage(item => engine.receive(item));
    await provider.start(control.signal);
  }
  await poll([422,"/setup"], [411,"@AlongWork_bot help"], [411,"/setup@AlongWork_bot"]);
  assert.match(replies[0], /Only the linked manager/);
  assert.match(replies[1], /setup@AlongWork_bot/);
  assert.match(replies[2], /enabled/);
  await poll([422,"@AlongWork_bot remind us in 5 minutes to close"], [411,"remind everyone tomorrow to check in"]);
  assert.deepEqual(received, ["@along remind us in 5 minutes to close", "remind everyone tomorrow to check in"]);
  await poll([411,"/disconnect"], [422,"/remind us tomorrow to close"]);
  assert.equal(received.length, 2);
  assert.deepEqual(inbox.staffGroups(bot.id, "411"), []);
});

async function pollTeam(lines: string[]) {
  const store = new ConversationStore(":memory:", { keepContext: false });
  const inbox = store.telegramInbox(), stop = new AbortController();
  const replies: { topicId?: number; text: string }[] = [], messages: string[] = [];
  let bindings = 0;
  const bind = inbox.bindContacts.bind(inbox);
  inbox.bindContacts = (...args) => { bindings++; bind(...args); };
  const provider = new TelegramMessagingProvider(api({
    connect: async () => ({ ...bot, aliases: ["OtherAlong"], privateTopics: true }),
    updates: async offset => {
      if (offset) { stop.abort(); return []; }
      return lines.map((text, i) => ({ update_id: i + 1, message: {
        ...dm, text, message_id: i + 1, date: Math.floor(Date.now() / 1000), is_topic_message: true, message_thread_id: 42,
      } }));
    },
    send: async (to, text) => {
      replies.push({ topicId: to.topicId, text: String(text) });
      return { id: "7", date: new Date().toISOString() };
    },
  }), inbox, { ...config, team: { telegramTeam: async () => ({ contacts: [], reply: "Team" }) } }, () => {});
  provider.onMessage(item => { messages.push(item.message.text); item.done?.(); });
  try {
    await provider.start(stop.signal);
    return { replies, messages, bindings, active: inbox.subscribed("411", "crunch-manager") };
  } finally { store.close(); }
}

test("team commands and onboarding replies stay in the original private Telegram topic", async () => {
  const { replies } = await pollTeam(["/id", "/team", "/onboard", "/cancel"]);
  assert.deepEqual(replies.map(reply => reply.topicId), [42, 42, 42, 42]);
});

test("a bot-addressed /stop or /start interrupts onboarding and updates the DM subscription", async () => {
  const stopped = await pollTeam(["hello", "/onboard", "/stop@AlongWork_bot", "next message"]);
  assert.equal(stopped.active, false);
  assert.deepEqual(stopped.messages, ["hello", "/stop", "next message"]);
  const restarted = await pollTeam(["/stop", "/onboard", "/start@OtherAlong invite", "next message"]);
  assert.equal(restarted.active, true);
  assert.deepEqual(restarted.messages, ["/start", "next message"]);
});

test("local onboarding steps and /id avoid rewriting the roster in SQLite", async () => {
  const { replies, bindings } = await pollTeam(["/id", "/onboard", "Alex", "Math", "skip", "/cancel"]);
  assert.equal(replies.length, 6);
  assert.equal(bindings, 1, "bind once when connecting");
});

test("team commands recognize bot aliases and ignore commands addressed to other bots during onboarding", async () => {
  const { replies, messages } = await pollTeam(["/onboard@OtherAlong", "/stop@OtherBot", "/cancel@OtherAlong", "hello"]);
  assert.equal(replies.length, 2);
  assert.match(replies[0].text, /Welcome/);
  assert.match(replies[1].text, /No changes saved/);
  assert.deepEqual(messages, ["hello"]);
});

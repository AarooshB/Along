import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { InteractionEngine } from "../src/engine.ts";
import type { OutboxMessage } from "../src/harness.ts";
import { ConversationStore } from "../src/store.ts";
import { readTelegramMessage, readTelegramSetupId, TelegramMessagingProvider } from "../src/telegram.ts";
import { TelegramApi, TelegramError, type TelegramTarget, type TelegramUpdate } from "../src/telegramApi.ts";
import { TelegramStore } from "../src/telegramStore.ts";

const account = { id: "123", is_bot: true, username: "AlongWork_bot", seesGroups: false };
const person = { id: 411, is_bot: false };
const privateText = (id: number, date: number, text: string) => ({
  update_id: id, message: { message_id: id, date, chat: { type: "private", id: person.id }, from: person, text },
});
const groupText = (id: number, date: number, topic?: number, chatId = -200) => ({
  update_id: id, message: {
    message_id: id, date, chat: { type: "supergroup", id: chatId }, from: person, text: "note " + id,
    ...(topic ? { is_topic_message: true, message_thread_id: topic } : {}),
  },
});
const membership = (id: number, date: number, before: string, after: string) => ({
  update_id: id, my_chat_member: {
    date, chat: { type: "supergroup", id: -200 },
    old_chat_member: { user: { id: 123, is_bot: true }, status: before },
    new_chat_member: { user: { id: 123, is_bot: true }, status: after },
  },
});

/** Reopen the same on-disk DB on each call, as the real listener does on a restart. */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "along-telegram-lifetime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return async (now: number, updates: TelegramUpdate[], direct: OutboxMessage[] = [], accountId = "employee", userId = "411",
    approved = ["-200", "-2000"]) => {
    const store = new ConversationStore(join(dir, "listener.sqlite"), { keepContext: false });
    const inbox = store.telegramInbox(), control = new AbortController();
    const received: string[] = [], sent: TelegramTarget[] = [], results: string[] = [];
    let loaded = false;
    const provider = new TelegramMessagingProvider({
      connect: async () => ({ ...account, connectedAt: now * 1000 }),
      updates: async (_offset, signal) => {
        if (!loaded) { loaded = true; return updates; }
        if (direct.length) await wait(10_000, undefined, { signal });
        control.abort();
        return [];
      },
      send: async target => { sent.push(target); return { id: "99", date: new Date().toISOString() }; },
    }, inbox, {
      contacts: new Map([[userId, accountId]]), groupIds: new Set(approved), wakeWord: "along",
      outbox: {
        claimOutbox: async () => direct,
        reportOutbox: async (_id, status) => { results.push(status); if (results.length === direct.length) control.abort(); },
      },
    }, () => {});
    provider.onMessage(item => { received.push(item.message.conversationId + " " + item.message.text); item.done?.(); });
    try {
      await provider.start(AbortSignal.any([control.signal, t.signal, AbortSignal.timeout(3000)]));
      assert.equal(inbox.unfinished().length, 0);
      return { received, sent, results, active: inbox.subscribed(userId, accountId) };
    } finally {
      store.close();
    }
  };
}

test("the first verified binding drops pre-link commands and old /start entries, then preserves legitimate downtime traffic", async t => {
  const run = fixture(t);
  const old = await run(100, [privateText(1, 70, "/start"), privateText(2, 80, "approve"), groupText(3, 90)]);
  assert.deepEqual(old.received, []);
  assert.equal(old.active, false);
  const next = await run(200, [privateText(4, 130, "/start"), privateText(5, 131, "hello")]);
  assert.equal(next.active, true);
  assert.deepEqual(next.received, ["telegram:123:411 /start", "telegram:123:411 hello"]);
});

test("a new group grant rejects earlier commands, admits the first current message, and survives a restart", async t => {
  const run = fixture(t);
  await run(100, [privateText(1, 110, "/start")], [], "employee", "411", []);
  const granted = await run(200, [groupText(2, 190), groupText(3, 200)]);
  assert.deepEqual(granted.received, ["telegram:123:-200 note 3"]);
  const restart = await run(300, [groupText(4, 198), groupText(5, 230)]);
  assert.deepEqual(restart.received, ["telegram:123:-200 note 5"]);
});

test("reapproving a removed room cannot revive its topics, old commands or proactive reminders", async t => {
  const run = fixture(t), room = "telegram:123:-200", other = room + "0";
  const target = (id: number, toConversation: string) => ({ id, toConversation, text: "scheduled for the original audience" });
  await run(100, [groupText(1, 110), groupText(2, 111, 13), groupText(3, 112, undefined, -2000)]);
  // Telegram can send membership updates for an unlisted room. A restart with the
  // room off the operator's list is sufficient to revoke it even without an update.
  await run(200, [membership(4, 210, "member", "kicked"), membership(5, 215, "kicked", "member")],
    [], "employee", "411", ["-2000"]);
  const next = await run(300, [groupText(6, 280, 13), groupText(7, 301, 13)], [
    target(1, room), target(2, room + ":topic:13"), target(3, other),
  ]);
  assert.equal(next.received.length, 1);
  assert.match(next.received[0], /^telegram:123:-200:membership:\d+:topic:13 note 7$/);
  assert.deepEqual(next.results, ["failed", "failed", "accepted"]);
  assert.deepEqual(next.sent, [{ chatId: "-2000" }]);
  const fresh = next.received[0].split(" ")[0];
  const quiet = await run(400, [groupText(8, 380, 13)], [target(4, fresh)]);
  assert.deepEqual(quiet.received, [fresh + " note 8"]);
  assert.deepEqual(quiet.sent, [{ chatId: "-200", topicId: 13 }]);
  await run(500, [privateText(9, 510, "hello")], [], "employee", "411", []);
  const again = await run(600, [groupText(10, 610, 13)], [target(5, fresh)]);
  assert.notEqual(again.received[0].split(" ")[0], fresh);
  assert.deepEqual(again.results, ["failed"]);
});

test("blocking before the first DM prevents a delayed /start from resubscribing the user", async t => {
  const run = fixture(t);
  const blocked = (id: number, date: number, status: string) => ({
    update_id: id, my_chat_member: {
      date, chat: { type: "private", id: 411 }, new_chat_member: { user: { id: 123, is_bot: true }, status },
    },
  });
  const dm = { id: 1, text: "private", toTelegramUserId: "411" };
  await run(100, [blocked(1, 130, "kicked")]);
  const late = await run(200, [privateText(2, 120, "/start"), blocked(3, 140, "member"), privateText(4, 150, "hello")], [dm]);
  assert.deepEqual(late.received, ["telegram:123:411 hello"]);
  assert.deepEqual(late.results, ["failed"]);
  assert.equal(late.active, false);
  const resumed = await run(300, [privateText(5, 240, "/start"), privateText(6, 200, "/stop")], [{ ...dm, id: 2 }]);
  assert.deepEqual(resumed.received, ["telegram:123:411 /start"]);
  assert.deepEqual(resumed.results, ["accepted"]);
});

test("an explicit stop survives both a restart and a role change until /start", async t => {
  const run = fixture(t);
  const dm = { id: 1, text: "a private message", toTelegramUserId: "411" };
  await run(100, [privateText(1, 111, "/start"), privateText(2, 120, "/stop")]);
  const restarted = await run(200, [privateText(3, 180, "hello")], [dm]);
  assert.equal(restarted.active, false);
  assert.deepEqual(restarted.sent, []);
  const promoted = await run(300, [privateText(4, 210, "approve"), privateText(5, 310, "hello")],
    [{ ...dm, id: 2 }], "manager");
  assert.deepEqual(promoted.received, ["telegram:123:411 hello"]);
  assert.deepEqual(promoted.sent, []);
  assert.equal(promoted.active, false);
  const resumed = await run(400, [privateText(6, 330, "/start")], [dm, { ...dm, id: 3 }], "manager");
  assert.equal(resumed.active, true);
  assert.deepEqual(resumed.results, ["failed", "accepted"]);
  assert.deepEqual(resumed.sent, [{ chatId: "411" }]);
});

test("moving an employee to another Telegram ID requires fresh consent and never resends a prior delivery", async t => {
  const run = fixture(t);
  const start = (id: number, date: number) => ({
    update_id: id, message: { ...privateText(id, date, "/start").message,
      chat: { type: "private", id: 422 }, from: { id: 422, is_bot: false } },
  });
  const before = { id: 1, text: "old", deliveryId: "00000000-0000-4000-8000-000000000001", attempt: 1, toTelegramUserId: "411" };
  const after = { ...before, id: 2, text: "new", deliveryId: "00000000-0000-4000-8000-000000000002", toTelegramUserId: "422" };
  assert.deepEqual((await run(100, [privateText(1, 110, "/start")], [before])).sent, [{ chatId: "411" }]);
  const linked = await run(200, [start(2, 150), privateText(3, 220, "still there?")], [], "employee", "422");
  assert.deepEqual(linked.received, []);
  assert.equal(linked.active, false);
  const fresh = await run(300, [start(4, 250)], [{ ...before, attempt: 2, toTelegramUserId: "422" }, after], "employee", "422");
  assert.deepEqual(fresh.results, ["accepted", "accepted"]);
  assert.deepEqual(fresh.sent, [{ chatId: "422" }]);
});

test("removing and re-adding a bot invalidates old topic sends, pending replies and delayed membership changes", async t => {
  const run = fixture(t);
  const before = "telegram:123:-200", after = before + ":membership:5", other = before + "0";
  const targets = (...rooms: string[]) => rooms.map((toConversation, i) => ({ id: i + 1, text: "check", toConversation }));
  await run(100, [groupText(1, 101), groupText(2, 102, 13), groupText(3, 103, undefined, -2000)]);
  const changed = await run(200, [
    groupText(4, 150), membership(5, 160, "member", "left"), membership(6, 170, "left", "member"),
    groupText(7, 155, 13), groupText(8, 180, 13), membership(9, 159, "administrator", "kicked"),
    membership(10, 170, "left", "member"), membership(11, 190, "member", "administrator"),
  ], targets(before, before + ":topic:13", after + ":topic:13", other));
  assert.deepEqual(changed.received, [after + ":topic:13 note 8"]);
  assert.deepEqual(changed.results, ["failed", "failed", "accepted", "accepted"]);
  assert.deepEqual(changed.sent, [{ chatId: "-200", topicId: 13 }, { chatId: "-2000" }]);
  const restart = await run(300, [
    membership(5, 160, "member", "left"), membership(12, 220, "administrator", "member"), groupText(13, 240, 13),
  ]);
  assert.deepEqual(restart.received, [after + ":topic:13 note 13"]);
});

test("a successful connection uses the provider's timestamp to separate setup from old messages", async t => {
  const date = "Mon, 16 Nov 2026 20:12:30 GMT";
  const api = new TelegramApi("123:fake", async url => Response.json({ ok: true,
    result: String(url).endsWith("getMe") ? { ...account, id: 123 } : { url: "" },
  }, { headers: { date } }));
  assert.equal((await api.connect(t.signal)).connectedAt, Date.parse(date) + 1000);
});

test("leaving a group invalidates both the in-flight reply and commands still in its topic queue", { timeout: 3000 }, async t => {
  const store = new ConversationStore(":memory:", { keepContext: false });
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const started = Promise.withResolvers<void>(), resumed = Promise.withResolvers<void>();
  const turns: string[] = [], replies: string[] = [];
  let page = 0;
  const provider = new TelegramMessagingProvider({
    connect: async () => ({ ...account, connectedAt: 100_000 }),
    updates: async (_offset, signal) => {
      if (++page === 1) return [groupText(1, 111, 13), groupText(2, 112, 13)];
      if (page === 2) {
        await started.promise;
        return [membership(3, 115, "member", "kicked"), membership(4, 120, "left", "member"), groupText(5, 125, 13)];
      }
      resumed.resolve();
      await wait(10_000, undefined, { signal });
      return [];
    },
    send: async (_target, text) => { replies.push(String(text)); return { id: "6", date: new Date().toISOString() }; },
  }, inbox, { contacts: new Map([["411", "alex"]]), groupIds: new Set(["-200"]), wakeWord: "along" }, () => {});
  const engine = new InteractionEngine(store, { mode: "harness", harness: {
    relay: async message => {
      turns.push(message.text);
      if (message.text === "note 1") { started.resolve(); await resumed.promise; }
      return "Reply to " + message.text;
    },
  } }, () => {});
  provider.onMessage(item => engine.receive(item));
  const listening = provider.start(AbortSignal.any([control.signal, t.signal]));
  await resumed.promise;
  await engine.drain();
  control.abort();
  await listening;
  assert.deepEqual(turns, ["note 1", "note 5"]);
  assert.deepEqual(replies, ["Reply to note 5"]);
  assert.deepEqual(inbox.unfinished(), []);
});

test("a delayed block cannot override a subsequent explicit start", async t => {
  const run = fixture(t);
  const blocked = (id: number, date: number) => ({
    update_id: id, my_chat_member: {
      date, chat: { type: "private", id: 411 },
      new_chat_member: { user: { id: 123, is_bot: true }, status: "kicked" },
    },
  });
  await run(100, [privateText(1, 110, "/start"), blocked(2, 120), privateText(3, 130, "/start")]);
  assert.equal((await run(200, [blocked(4, 120)])).active, true);
  assert.equal((await run(300, [blocked(5, 150)])).active, false);
});

test("upgrading a listener preserves stopped DMs, already verified accounts and trusted group topics", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const room = "telegram:123:-200:topic:13";
  db.exec(`CREATE TABLE telegram_dm (user_id TEXT PRIMARY KEY, account TEXT NOT NULL, active INTEGER NOT NULL) STRICT;
    INSERT INTO telegram_dm VALUES ('411','employee',0),('422','other',1);
    CREATE TABLE outbox_groups (channel TEXT NOT NULL, conversation_id TEXT NOT NULL, line TEXT NOT NULL,
      PRIMARY KEY(channel,conversation_id)) STRICT;`);
  db.prepare("INSERT INTO outbox_groups VALUES ('telegram', ?, '123')").run(room);
  const contacts = new Map([["411", "employee"], ["422", "other"]]);
  const opts = { contacts, groupIds: new Set(["-200"]), wakeWord: "along" };
  for (const id of [1, 2]) {
    const inbox = new TelegramStore(db);
    inbox.bindContacts(contacts, 300_000, { botId: "123", groupIds: opts.groupIds });
    const earlier = readTelegramMessage(privateText(id, 100, "hello").message, account, opts);
    assert.equal(inbox.accept("123", id, earlier), true);
    assert.deepEqual(inbox.readyUsers(contacts), ["422"]);
    assert.equal(inbox.receipts.groupLine(room), "123");
    const topic = readTelegramMessage(groupText(40, 200, 13).message, account, opts);
    assert.equal(inbox.inCurrentRoom(topic)?.message.conversationId, room);
  }
});

test("a persisted explicit pause survives restarts and resuming drops the old delivery window", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const contacts = new Map([["411", "employee"]]);
  const options = { contacts, groupIds: new Set<string>(), wakeWord: "along" };
  let inbox = new TelegramStore(db);
  inbox.bindContacts(contacts, 100_000);
  const accept = (id: number, date: number, text: string) => inbox.accept("123", id,
    readTelegramMessage(privateText(id, date, text).message, account, options));
  accept(1, 110, "/start");
  accept(2, 120, "/stop");
  inbox = new TelegramStore(db);
  inbox.bindContacts(contacts, 130_000);
  const missed = new Date(125_000).toISOString();
  assert.equal(inbox.outboxConsent("411", "employee", missed), "paused");
  assert.equal(inbox.outboxConsent("411", "other", missed), "failed");
  accept(3, 140, "/start");
  accept(4, 150, "/start");
  assert.equal(inbox.outboxConsent("411", "employee", missed), "paused");
  assert.deepEqual(inbox.outboxConsent("411", "employee", new Date(145_000).toISOString()), { version: "411:4" });
});

test("operator ID lookup accepts real staff /id messages and excludes bot, guest and forwarded contexts", () => {
  const bot = { ...account, aliases: ["SecondBot"] };
  const direct = privateText(1, 100, "/id").message;
  const group = { ...groupText(2, 101).message, text: "/id@secondbot" };
  assert.deepEqual(readTelegramSetupId(direct, bot), { userId: "411", groupId: undefined });
  assert.deepEqual(readTelegramSetupId(group, bot), { userId: "411", groupId: "-200" });
  for (const patch of [
    { text: "/id@AnotherBot" }, { text: "/id something" }, { guest_query_id: "guest" }, { via_bot: {} },
    { sender_business_bot: {} }, { sender_chat: {} }, { forward_origin: {} }, { is_from_offline: true },
    { chat: { type: "supergroup", id: 411 } }, { chat: { type: "private", id: 422 } },
    { chat: { type: "supergroup", id: -98, is_direct_messages: true } },
  ]) assert.equal(readTelegramSetupId({ ...group, ...patch }, bot), undefined);
});

test("a rejoin after a missed leave still requires a fresh room identity", async t => {
  const run = fixture(t);
  const room = "telegram:123:-200";
  await run(100, [groupText(1, 120)]);
  const after = await run(300, [membership(2, 210, "kicked", "member"), groupText(3, 260)],
    [{ id: 1, text: "old", toConversation: room }, { id: 2, text: "new", toConversation: room + ":membership:2" }]);
  assert.deepEqual(after.received, [room + ":membership:2 note 3"]);
  assert.deepEqual(after.results, ["failed", "accepted"]);
});

test("removal invalidates both the reactive and proactive group replies already waiting to post", { timeout: 4000 }, async t => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const control = new AbortController();
  const sending = Promise.withResolvers<void>(), resumed = Promise.withResolvers<void>();
  const results: string[] = [];
  let posts = 0, calls = 0, poll = 0;
  const provider = new TelegramMessagingProvider({
    connect: async () => ({ ...account, connectedAt: 100_000 }),
    updates: async (_offset, signal) => {
      if (++poll === 1) return [groupText(1, 115, 13)];
      if (poll === 2) {
        await sending.promise;
        return [membership(2, 120, "member", "kicked"), membership(3, 125, "kicked", "member"), groupText(4, 130, 13)];
      }
      resumed.resolve();
      await wait(10_000, undefined, { signal });
      return [];
    },
    send: async (_target, _content, _signal, permitted) => {
      if (++calls === 2) sending.resolve();
      await resumed.promise;
      if (permitted && !permitted()) throw new TelegramError(403);
      posts++;
      return { id: "12", date: new Date().toISOString() };
    },
  }, store.telegramInbox(), {
    contacts: new Map([["411", "employee"]]), groupIds: new Set(["-200"]), wakeWord: "along",
    outbox: {
      claimOutbox: async () => [{ id: 1, text: "old reminder", toConversation: "telegram:123:-200:topic:13" }],
      reportOutbox: async (_id, status) => { results.push(status); control.abort(); },
    },
  }, () => {});
  let reply: Promise<void> | undefined;
  provider.onMessage(item => {
    if (!reply) reply = item.send("old reply").then(result => { results.push(result.status); });
    item.done?.();
  });
  await provider.start(AbortSignal.any([control.signal, t.signal]));
  await reply;
  assert.deepEqual(results, ["failed", "failed"]);
  assert.equal(posts, 0);
});

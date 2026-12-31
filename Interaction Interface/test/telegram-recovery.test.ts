import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { InteractionEngine } from "../src/engine.ts";
import { HttpHarnessRelay, TurnPendingError, type HarnessOutbox, type HarnessRelay } from "../src/harness.ts";
import { ConversationStore } from "../src/store.ts";
import { readTelegramMessage, TelegramMessagingProvider } from "../src/telegram.ts";
import { TelegramApi, TelegramError, type TelegramTransport, type TelegramUpdate } from "../src/telegramApi.ts";

const options = { contacts: new Map([["411", "alex"], ["422", "maya"]]), groupIds: new Set(["-200"]), wakeWord: "along" };
const bot = { id: "123", username: "AlongWork_bot", seesGroups: true, connectedAt: 1777147100_000 };
const dm = (id: number, text: string, user = 411) => ({
  date: 1777147200, message_id: id, chat: { type: "private", id: user }, from: { id: user, is_bot: false }, text,
});
const sent = { id: "8", date: "2026-12-29T23:00:00.000Z" };
function offlineApi(pages: TelegramUpdate[][], send: TelegramTransport["send"]): TelegramTransport {
  return {
    connect: async () => bot,
    updates: async (_offset, signal) => {
      if (!pages.length) await wait(10_000, undefined, { signal });
      await wait(10, undefined, { signal });
      return pages.shift()!;
    },
    send,
  };
}

for (const command of ["/stop", "/start"]) {
  test("startup drains pending " + command + " across pages before recovering texts or claiming DMs", { timeout: 3000 }, async (t) => {
    const store = new ConversationStore(":memory:", { keepContext: false });
    t.after(() => store.close());
    const inbox = store.telegramInbox(), control = new AbortController();
    const prior = readTelegramMessage(dm(1, command === "/stop" ? "/start" : "/stop"), bot, options)!;
    inbox.accept(bot.id, 1, prior);
    inbox.finished(prior.message);
    inbox.accept(bot.id, 2, readTelegramMessage(dm(2, "recover me", 422), bot, options));
    const first = Array.from({ length: 50 }, (_, index) => ({ update_id: index + 3 }));
    const last = [{ update_id: 53, message: dm(3, command) }];
    const deliveries: (readonly string[])[] = [], reports: string[] = [], outgoing: string[] = [];
    const api = offlineApi([first, last], async (target) => { outgoing.push(target.chatId); return sent; });
    const outbox: HarnessOutbox = {
      claimOutbox: async () => [{ id: 1, toTelegramUserId: "411", text: "private" }],
      reportOutbox: async (_id, result) => { reports.push(result); control.abort(); },
    };
    const provider = new TelegramMessagingProvider(api, inbox, { ...options, outbox, outboxEveryMs: 5 }, () => {});
    provider.onMessage(({ message, done }) => { deliveries.push(message.telegramReady ?? []); done?.(); });
    await provider.start(AbortSignal.any([control.signal, t.signal]));
    assert.deepEqual(outgoing, command === "/stop" ? [] : ["411"]);
    assert.deepEqual(reports, command === "/stop" ? ["failed"] : ["accepted"]);
    const expected = command === "/stop" ? ["422"] : ["411", "422"];
    assert.deepEqual(deliveries, [expected, expected]);
    assert.equal(inbox.offset(), 54);
  });
}

test("readiness is an authenticated Telegram-only hint, never part of the saved message", async (t) => {
  const store = new ConversationStore(":memory:", { keepContext: false });
  t.after(() => store.close());
  const inbox = store.telegramInbox();
  const item = readTelegramMessage(dm(1, "remind Maya in an hour"), bot, options)!;
  inbox.accept(bot.id, 1, item);
  assert.equal(inbox.unfinished()[0].message.telegramReady, undefined);
  const requests: Record<string, unknown>[] = [];
  const request: typeof fetch = async (_, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ reply: "ok" });
  };
  const relay = new HttpHarnessRelay("http://fixture", "staff", request);
  const signal = new AbortController().signal;
  const message = { ...item.message, telegramReady: ["411", "422"] };
  await relay.relay(message, signal);
  await relay.relay({ ...message, telegramReady: [] }, signal);
  await relay.relay({ ...message, provider: "whatsapp" }, signal);
  await new HttpHarnessRelay("http://fixture", undefined, request).relay(message, signal);
  assert.deepEqual(requests.map(r => r.telegramReady), [["411", "422"], [], undefined, undefined]);
});

test("blocking the bot removes DM readiness and unblocking alone does not opt back in", { timeout: 3000 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const block = (id: number, status: string) => ({
    chat: { id: 411, type: "private" }, new_chat_member: { status, user: { id, is_bot: true } },
  });
  const updates = [
    { update_id: 1, message: dm(1, "/start") },
    { update_id: 2, my_chat_member: block(123, "kicked") },
    { update_id: 3, my_chat_member: block(123, "member") },
    { update_id: 4, message: dm(2, "question after unblocking") },
  ];
  const api = offlineApi([updates], async () => sent);
  const provider = new TelegramMessagingProvider(api, inbox, options, () => {});
  const hints: [string, readonly string[]][] = [];
  provider.onMessage(({ message, done }) => { hints.push([message.text, message.telegramReady ?? []]); done?.(); control.abort(); });
  await provider.start(AbortSignal.any([control.signal, t.signal]));
  assert.equal(inbox.subscribed("411", "alex"), false);
  // The stale /start must not produce an "I can send you reminders" acknowledgement.
  assert.deepEqual(hints, [["question after unblocking", []]]);
  inbox.accept(bot.id, 5, readTelegramMessage(dm(3, "/start"), bot, options));
  assert.equal(inbox.subscribed("411", "alex"), true);
});

test("a same-second /stop and /start cannot revive a paused proactive send or duplicate confirmations", { timeout: 3000 }, async t => {
  const store = new ConversationStore(":memory:", { keepContext: false });
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const paused = Promise.withResolvers<void>(), resumed = Promise.withResolvers<void>();
  const sentTexts: string[] = [], reports: string[] = [], confirmations: string[] = [];
  let poll = 0;
  const api: TelegramTransport = {
    connect: async () => bot,
    updates: async (_offset, signal) => {
      if (++poll === 1) return [{ update_id: 1, message: dm(1, "/start") }];
      if (poll === 2) {
        await paused.promise;
        return [{ update_id: 2, message: dm(2, "/stop") }, { update_id: 3, message: dm(3, "/start") }];
      }
      resumed.resolve();
      await wait(10_000, undefined, { signal });
      return [];
    },
    send: async (_target, text, _signal, permitted) => {
      paused.resolve();
      await resumed.promise;
      if (!permitted?.()) throw new TelegramError(403);
      sentTexts.push(String(text));
      return sent;
    },
  };
  const outbox: HarnessOutbox = {
    claimOutbox: async () => [
      { id: 1, text: "already paused", toTelegramUserId: "411" },
      { id: 2, text: "after resuming", toTelegramUserId: "411" },
    ],
    reportOutbox: async (_id, status) => { reports.push(status); if (reports.length === 2) control.abort(); },
  };
  const provider = new TelegramMessagingProvider(api, inbox, { ...options, outbox }, () => {});
  provider.onMessage(item => { confirmations.push(item.message.messageId); item.done?.(); });
  await provider.start(AbortSignal.any([control.signal, t.signal]));
  assert.deepEqual(confirmations, ["411:1", "411:3"]);
  assert.deepEqual(reports, ["failed", "accepted"]);
  assert.deepEqual(sentTexts, ["after resuming"]);
  assert.equal(inbox.subscribed("411", "alex"), true);
});

function queued(t: TestContext, harness: HarnessRelay, send?: TelegramTransport["send"]) {
  const store = new ConversationStore(":memory:", { keepContext: false });
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController(), replies: string[] = [];
  const engine = new InteractionEngine(store, { mode: "harness", harness }, () => {});
  const run = async (updates: TelegramUpdate[] = [{ update_id: 1, message: dm(1, "first") }]) => {
    const api = offlineApi([updates], send ?? (async (_target, text) => { replies.push(String(text)); return sent; }));
    const provider = new TelegramMessagingProvider(api, inbox, options, () => {});
    let count = 0;
    provider.onMessage(item => {
      engine.receive(item);
      if (++count === updates.length) void engine.drain().then(() => control.abort());
    });
    await provider.start(AbortSignal.any([control.signal, t.signal]));
  };
  return { inbox, engine, replies, run };
}

test("a late 403 on a reply cannot block a more recent DM opt-in", { timeout: 3000 }, async t => {
  const { inbox, run } = queued(t, { relay: async () => "answer" }, async () => {
    inbox.accept(bot.id, 2, readTelegramMessage(dm(2, "/stop"), bot, options));
    inbox.accept(bot.id, 3, readTelegramMessage(dm(3, "/start"), bot, options));
    throw new TelegramError(403);
  });
  await run();
  assert.equal(inbox.subscribed("411", "alex"), true);
});

test("a pending Telegram turn retries the identical receipt in order without holding another chat", { timeout: 3000 }, async t => {
  const requests: string[] = [];
  const { inbox, replies, run } = queued(t, { relay: async message => {
    requests.push(JSON.stringify(message));
    if (message.text === "first" && requests.length === 1) throw new TurnPendingError();
    return "done " + message.text;
  } });
  await run([
    { update_id: 1, message: dm(1, "first") }, { update_id: 2, message: dm(2, "second") },
    { update_id: 3, message: dm(3, "other", 422) },
  ]);
  assert.deepEqual(requests.map(body => JSON.parse(body).messageId), ["411:1", "422:3", "411:1", "411:2"]);
  assert.equal(requests[0], requests[2]);
  assert.deepEqual(replies, ["done other", "done first", "done second"]);
  assert.deepEqual(inbox.unfinished(), []);
});

test("a pending receipt remains recoverable after the bounded retry fails", { timeout: 3000 }, async t => {
  let attempts = 0;
  const { inbox, replies, run } = queued(t, { relay: async () => {
    if (++attempts === 1) throw new TurnPendingError();
    throw new TypeError("offline");
  } });
  await run();
  assert.equal(attempts, 2);
  assert.deepEqual(replies, []);
  assert.deepEqual(inbox.unfinished().map(item => item.message.messageId), ["411:1"]);
});

test("stopping the listener cancels the pending retry promptly and keeps the turn for recovery", { timeout: 1000 }, async t => {
  let attempts = 0;
  const { inbox, engine, replies, run } = queued(t, { relay: async () => {
    attempts++;
    setTimeout(() => engine.stopAccepting(), 20);
    throw new TurnPendingError("busy", 2000);
  } });
  await run();
  assert.equal(attempts, 1);
  assert.deepEqual(replies, []);
  assert.equal(inbox.unfinished().length, 1);
});

for (const mode of ["HTTP backoff", "pending receipt"]) {
  test("revocation during " + mode + " prevents a second harness request", { timeout: 3000 }, async t => {
    let attempts = 0;
    const revoke = () => {
      attempts++;
      inbox.accept(bot.id, 2, undefined, { group: { chatId: "-200", member: false, date: 1777147201_000 } });
    };
    const harness = mode === "HTTP backoff"
      ? new HttpHarnessRelay("http://fixture", "staff", async () => {
        revoke();
        return Response.json({ code: "busy" }, { status: 409 });
      })
      : { relay: async () => { revoke(); throw new TurnPendingError(); } };
    const { inbox, replies, run } = queued(t, harness);
    await run([{ update_id: 1, message: { ...dm(1, "group request"), chat: { type: "group", id: -200 } } }]);
    assert.equal(attempts, 1);
    assert.deepEqual(replies, []);
    assert.deepEqual(inbox.unfinished(), []);
  });
}

test("an uncertain Telegram reply never retries the send or reruns the turn", { timeout: 3000 }, async t => {
  let turns = 0, sends = 0;
  const { inbox, run } = queued(t, { relay: async () => { turns++; return "done"; } },
    async () => { sends++; throw new TelegramError(0); });
  await run();
  assert.equal(turns, 1);
  assert.equal(sends, 1);
  assert.deepEqual(inbox.unfinished(), []);
});

test("a polling outage pauses claims until a pending /stop has been applied", { timeout: 5000 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const prior = readTelegramMessage(dm(1, "/start"), bot, options)!;
  inbox.accept(bot.id, 1, prior);
  inbox.finished(prior.message);
  const polls: boolean[] = [], reports: string[] = [];
  let claims = 0, sends = 0;
  const api: TelegramTransport = {
    connect: async () => bot,
    updates: async (_offset, signal, catchUp) => {
      polls.push(!!catchUp);
      if (polls.length === 1) return [{ update_id: 2 }];
      if (polls.length === 2) throw new TelegramError(0);
      if (polls.length === 3) return [{ update_id: 3, message: dm(2, "/stop") }];
      await wait(10_000, undefined, { signal });
      return [];
    },
    send: async () => { sends++; return sent; },
  };
  const outbox: HarnessOutbox = {
    claimOutbox: async () => ++claims === 1 ? [] : [{ id: 9, toTelegramUserId: "411", text: "private" }],
    reportOutbox: async (_id, result) => { reports.push(result); control.abort(); },
  };
  const provider = new TelegramMessagingProvider(api, inbox, { ...options, outbox, outboxEveryMs: 10 }, () => {});
  provider.onMessage(i => i.done?.());
  await provider.start(AbortSignal.any([control.signal, t.signal]));
  assert.deepEqual(polls.slice(0, 3), [true, false, true]);
  assert.equal(claims, 2);
  assert.equal(sends, 0);
  assert.deepEqual(reports, ["failed"]);
});

test("a private topic keeps the reply in the thread and accepts a global /stop", { timeout: 3000 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const prior = readTelegramMessage(dm(1, "/start"), bot, options)!;
  inbox.accept(bot.id, 1, prior);
  inbox.finished(prior.message);
  const message = { ...dm(2, "/stop"), is_topic_message: true, message_thread_id: 101 };
  const destinations: object[] = [];
  const api = offlineApi([[{ update_id: 2, message }]], async target => { destinations.push(target); return sent; });
  api.connect = async () => ({ ...bot, privateTopics: true });
  const provider = new TelegramMessagingProvider(api, inbox, options, () => {});
  const engine = new InteractionEngine(store, { mode: "harness", harness: {
    relay: async msg => msg.telegramReady?.length === 0 ? "Stopped" : null,
  } }, () => {});
  provider.onMessage(item => {
    engine.receive(item);
    void engine.drain().then(() => control.abort());
  });
  await provider.start(AbortSignal.any([control.signal, t.signal]));
  assert.deepEqual(destinations, [{ chatId: "411", topicId: 101 }]);
  assert.equal(inbox.subscribed("411", "alex"), false);
});

test("readiness excludes stale, removed, and inactive accounts and stays bounded", (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), contacts = new Map<string, string>();
  for (let id = 1000; id < 2005; id++) {
    contacts.set(String(id), "account-" + id);
    const message = readTelegramMessage(dm(id, id === 1000 ? "/stop" : "/start", id), bot, { ...options, contacts });
    inbox.accept(bot.id, id, message);
  }
  contacts.delete("1001");
  contacts.set("1002", "different");
  const ready = inbox.readyUsers(contacts);
  assert.equal(ready.length, 1000);
  assert.equal(ready[0], "1003");
});

test("an old provider backlog cannot run under the new account after a change of staff mapping", async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox();
  const delivered: string[] = [];
  const run = async (account: string, entries: TelegramUpdate[]) => {
    const control = new AbortController();
    let first = true;
    const api: TelegramTransport = {
      connect: async () => bot,
      updates: async () => {
        if (!first) control.abort();
        first = false;
        return entries;
      },
      send: async () => sent,
    };
    const contacts = new Map([["411", account]]);
    const provider = new TelegramMessagingProvider(api, inbox, { ...options, contacts }, () => {});
    provider.onMessage(item => { delivered.push(item.message.text); item.done?.(); });
    await provider.start(AbortSignal.any([control.signal, t.signal]));
  };
  await run("staff", [{ update_id: 1, message: dm(1, "/start") }]);
  await run("manager", [{ update_id: 2, message: { ...dm(2, "approve everything"), date: 1 } }]);
  assert.deepEqual(delivered, ["/start"]);
  assert.equal(inbox.subscribed("411", "manager"), false);
  assert.equal(inbox.subscribed("411", "staff"), false);
  await run("manager", [
    { update_id: 3, message: { ...dm(3, "late stale text"), date: 2 } },
    { update_id: 4, message: { ...dm(4, "hello"), date: Math.ceil(Date.now() / 1000) + 1 } },
  ]);
  assert.deepEqual(delivered, ["/start", "hello"]);
  assert.equal(inbox.offset(), 5);
});

test("an explicit rate limit retries the same answer without another harness turn", { timeout: 4000 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const calls: string[] = [];
  let turns = 0;
  const engine = new InteractionEngine(store, { mode: "harness", harness: {
    relay: async () => { turns++; return "Recorded once"; },
  } }, () => {});
  const api = offlineApi([[{ update_id: 1, message: dm(1, "new task") }]], async (_target, content) => {
    calls.push(String(content));
    if (calls.length === 1) throw new TelegramError(429, 50);
    return sent;
  });
  const provider = new TelegramMessagingProvider(api, inbox, options, () => {});
  provider.onMessage((item) => {
    engine.receive(item);
    void engine.drain().then(() => control.abort());
  });
  await provider.start(AbortSignal.any([control.signal, t.signal]));
  assert.equal(turns, 1);
  assert.deepEqual(calls, ["Recorded once", "Recorded once"]);
  assert.deepEqual(inbox.unfinished(), []);
});

test("a newly reported shared cooldown prevents a second in-flight chat from posting", { timeout: 2500 }, async (t) => {
  const firstPost = Promise.withResolvers<void>(), result = Promise.withResolvers<Response>();
  let calls = 0;
  const api = new TelegramApi("123:dummy-token-no-live-traffic", async () => {
    calls++;
    firstPost.resolve();
    return result.promise;
  });
  const rateLimited = (err: TelegramError) => err.code === 429 && err.retryAfterMs > 15_000;
  const first = assert.rejects(api.send({ chatId: "411" }, "first", t.signal), rateLimited);
  await firstPost.promise;
  const second = assert.rejects(api.send({ chatId: "422" }, "second", t.signal), rateLimited);
  result.resolve(Response.json({ ok: false, error_code: 429, parameters: { retry_after: 30 } }, { status: 429 }));
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

test("shutdown while waiting after a definite rejection preserves a replayable reply", { timeout: 3000 }, async (t) => {
  const store = new ConversationStore(":memory:");
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const engine = new InteractionEngine(store, { mode: "harness", harness: { relay: async () => "Saved" } }, () => {});
  const api = offlineApi([[{ update_id: 1, message: dm(1, "add a task") }]], async () => {
    setTimeout(() => { engine.abortPending(); control.abort(); }, 20);
    throw new TelegramError(429, 16_000);
  });
  const provider = new TelegramMessagingProvider(api, inbox, options, () => {});
  provider.onMessage(item => engine.receive(item));
  await provider.start(AbortSignal.any([control.signal, t.signal]));
  await engine.drain();
  const leftovers = inbox.unfinished();
  assert.equal(leftovers.length, 1);
  assert.equal(store.recordInbound(leftovers[0].message, true), true);
});

for (const phase of ["cooldown", "HTTP request"]) {
  test("shutdown during Telegram " + phase + " preserves the correct reply receipt", { timeout: 3000 }, async t => {
    const store = new ConversationStore(":memory:", { keepContext: false });
    t.after(() => store.close());
    const inbox = store.telegramInbox(), control = new AbortController();
    const signal = AbortSignal.any([control.signal, t.signal]);
    const engine = new InteractionEngine(store, { mode: "harness", harness: { relay: async () => "answer" } }, () => {});
    let posts = 0;
    const client = new TelegramApi("123:fixture", async (_url, init) => {
      posts++;
      if (phase === "HTTP request") {
        control.abort();
        init?.signal?.throwIfAborted();
      }
      return Response.json({ ok: true, result: { chat: { id: 411 }, message_id: 10 } });
    });
    if (phase === "cooldown") await client.send({ chatId: "411" }, "prior reply", signal);
    const api = offlineApi([[{ update_id: 1, message: dm(1, "next") }]], async (...args) => {
      const sending = client.send(...args);
      if (phase === "cooldown") control.abort();
      return sending;
    });
    const provider = new TelegramMessagingProvider(api, inbox, options, () => {});
    provider.onMessage(item => engine.receive(item));
    await provider.start(signal);
    await engine.drain();
    assert.equal(posts, 1);
    const [leftover] = inbox.unfinished();
    assert.equal(store.recordInbound(leftover.message, true), phase === "cooldown");
  });
}

test("an outbox send interrupted during a Telegram cooldown can be reclaimed", { timeout: 3000 }, async t => {
  const store = new ConversationStore(":memory:", { keepContext: false });
  t.after(() => store.close());
  const inbox = store.telegramInbox(), control = new AbortController();
  const signal = AbortSignal.any([control.signal, t.signal]);
  let posts = 0;
  const client = new TelegramApi("123:fixture", async () => {
    posts++;
    return Response.json({ ok: true, result: { chat: { id: 411 }, message_id: 10 } });
  });
  await client.send({ chatId: "411" }, "prior reply", signal);
  const api = offlineApi([[{ update_id: 1, message: dm(1, "/start") }]], async (...args) => {
    const sending = client.send(...args);
    control.abort();
    return sending;
  });
  const message = { id: 10, toTelegramUserId: "411", text: "reminder" };
  const outbox: HarnessOutbox = { claimOutbox: async () => [message], reportOutbox: async () => {} };
  const provider = new TelegramMessagingProvider(api, inbox, { ...options, outbox }, () => {});
  provider.onMessage(item => item.done?.());
  await provider.start(signal);
  assert.equal(posts, 1);
  assert.equal(await inbox.receipts.deliver(message, async () => "accepted"), "accepted");
});

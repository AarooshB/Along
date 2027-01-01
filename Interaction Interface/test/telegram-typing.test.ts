import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { InteractionEngine } from "../src/engine.ts";
import { TurnPendingError, type HarnessRelay } from "../src/harness.ts";
import { ConversationStore } from "../src/store.ts";
import { TelegramMessagingProvider, readTelegramMessage } from "../src/telegram.ts";
import { TelegramApi, TelegramError, type TelegramTarget, type TelegramTransport, type TelegramUpdate } from "../src/telegramApi.ts";

const now = 1777147200_000;
const bot = { id: "123", username: "Along_bot", seesGroups: true, connectedAt: now, privateTopics: true };
const options = { contacts: new Map([["411", "alex"], ["422", "lee"]]), groupIds: new Set(["-200"]), wakeWord: "along" };
const dm = (id: number, text = "what is due?", user = 411) => ({
  date: now / 1000, message_id: id, chat: { type: "private", id: user }, from: { id: user, is_bot: false }, text,
});

async function setup(t: TestContext, opts: {
  typing?: TelegramTransport["typing"]; harness?: Partial<HarnessRelay>; replay?: boolean; demo?: boolean;
  broken?: "start" | "stop"; noRetry?: boolean;
} = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  const db = new ConversationStore(":memory:", { keepContext: false });
  const inbox = db.telegramInbox();
  if (opts.replay) inbox.accept(bot.id, 1, readTelegramMessage(dm(1), bot, options));
  const listener = new AbortController();
  const work = Promise.withResolvers<string | null>();
  const sent: string[] = [], log: string[] = [];
  const hints: { target: TelegramTarget; signal: AbortSignal }[] = [];
  let publish!: (updates: TelegramUpdate[]) => void, id = 1;
  const receive = async (...messages: unknown[]) => {
    publish(messages.map(message => ({ update_id: ++id, message })));
    await flush();
  };
  const engine = new InteractionEngine(db, { mode: "harness", harness: {
    relay: () => work.promise, ...opts.harness,
  } }, line => log.push(line));
  const api: TelegramTransport = {
    connect: async () => bot,
    updates: (_offset, signal) => new Promise(resolve => {
      const end = () => resolve([]);
      signal.addEventListener("abort", end, { once: true });
      publish = items => { signal.removeEventListener("abort", end); resolve(items); };
    }),
    typing: async (target, signal) => {
      hints.push({ target, signal });
      await opts.typing?.(target, signal);
    },
    downloadFile: async () => Buffer.from("receipt"),
    send: async (_target, text) => { sent.push(String(text)); return { id: "9", date: new Date().toISOString() }; },
  };
  const provider = new TelegramMessagingProvider(api, inbox, {
    ...options, ...(opts.demo ? {
      guest: { generate: async () => (await work.promise) ?? "guest" },
      team: { telegramTeam: async () => ({ contacts: [], reply: "team" }) },
    } : {}),
  }, line => log.push(line));
  provider.onMessage(incoming => {
    const fail = (): never => { throw new Error("optional feedback failed"); };
    if (opts.broken) incoming.onProcessing = opts.broken === "start" ? fail : () => fail;
    engine.receive(opts.noRetry ? { ...incoming, retryPending: false } : incoming);
  });
  const running = provider.start(listener.signal);
  t.after(async () => {
    listener.abort();
    engine.abortPending();
    work.resolve(null);
    await running;
    await engine.drain();
    db.close();
  });
  await flush();
  return { advance, receive, listener, engine, work, sent, hints, log, inbox };
}

test("slow staff replies show delayed typing in the right topic, without overlaps or waiting to send", async t => {
  const stalled = Promise.withResolvers<void>();
  const s = await setup(t, { typing: () => stalled.promise });
  await s.receive({ ...dm(2), is_topic_message: true, message_thread_id: 13 });
  await s.advance(1299);
  assert.equal(s.hints.length, 0);
  await s.advance(1);
  assert.deepEqual(s.hints.map(h => h.target), [{ chatId: "411", topicId: 13 }]);
  await s.advance(9000);
  assert.equal(s.hints.length, 1);
  s.work.resolve("Done");
  await flush();
  assert.deepEqual(s.sent, ["Done"]);
  assert.equal(s.hints[0].signal.aborted, true);
  stalled.reject(new Error("late provider rejection"));
  await s.advance(10000);
  assert.equal(s.hints.length, 1);
  assert.doesNotMatch(s.log.join(" "), /late provider|typing/i);
});

test("fast work and a queued second turn do not create stray hints", async t => {
  const s = await setup(t);
  await s.receive(dm(2), dm(3));
  await s.advance(1200);
  s.work.resolve("done");
  await s.engine.drain();
  await s.advance(10000);
  assert.equal(s.sent.length, 2);
  assert.equal(s.hints.length, 0);
});

test("refreshes during file processing for a bounded time, then delivers the actual answer", async t => {
  const s = await setup(t, { harness: { canUploadTelegram: async () => true, uploadTelegram: () => s.work.promise } });
  await s.receive({ ...dm(2, ""), document: { file_id: "invoice", file_name: "bill.pdf" } });
  await s.advance(1300);
  await s.advance(4000);
  assert.equal(s.hints.length, 2);
  for (let i = 0; i < 20; i++) await s.advance(4000);
  assert.equal(s.hints.length, 15);
  s.work.resolve("File saved");
  await s.engine.drain();
  assert.deepEqual(s.sent, ["File saved"]);
});

test("never indicates in groups, to strangers, during a pause, or for a recovered inbox item", async t => {
  const s = await setup(t, { replay: true });
  await s.receive({ ...dm(2), chat: { id: -200, type: "group" } }, dm(3, "hello", 900), dm(4, "/stop", 422));
  await s.receive({ ...dm(5, "hello", 422), is_topic_message: true, message_thread_id: 5 });
  await s.advance(5000);
  assert.equal(s.hints.length, 0);
  assert.equal(s.inbox.unfinished().length, 4);
});

test("a stop and subsequent opt-in invalidate a slow turn's status even in another private topic", async t => {
  const s = await setup(t, { typing: (_, signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  }) });
  await s.receive({ ...dm(2), is_topic_message: true, message_thread_id: 7 });
  await s.advance(1300);
  await s.receive(dm(3, "/stop@Along_bot"), dm(4, "/start"));
  assert.equal(s.hints[0].signal.aborted, true);
  await s.advance(4000);
  assert.equal(s.hints.length, 1);
});

test("demo generation and linked staff onboarding bypass feedback entirely", async t => {
  const s = await setup(t, { demo: true });
  await s.receive(dm(2, "hello", 900), dm(3, "/onboard"), dm(4, "Maya"), dm(5, "/id", 422));
  await s.advance(3000);
  assert.deepEqual(s.inbox.unfinished(), []);
  assert.equal(s.hints.length, 0);
  assert.equal(s.sent.length, 3);
  s.work.resolve("demo");
  await flush();
  assert.equal(s.sent.at(-1), "demo");
});

test("two slow private topics never post concurrent hints to the same chat", async t => {
  const s = await setup(t, { typing: async () => { await s.work.promise; } });
  await s.receive(...[2, 3].map(id => ({ ...dm(id), is_topic_message: true, message_thread_id: id })));
  await s.advance(1300);
  await s.advance(4000);
  assert.equal(s.hints.length, 1);
  s.work.resolve("answered");
  await s.engine.drain();
  assert.deepEqual(s.sent, ["answered", "answered"]);
});

for (const broken of ["start", "stop"] as const) {
  test("a synchronous feedback failure on " + broken + " cannot drop the answer", async t => {
    const s = await setup(t, { broken });
    await s.receive(dm(2));
    s.work.resolve("ok");
    await s.engine.drain();
    assert.deepEqual(s.sent, ["ok"]);
    assert.equal(s.inbox.unfinished().length, 0);
  });
}

for (const stop of ["abort", "drain", "listener"] as const) {
  test("cancels outstanding typing on " + stop, async t => {
    const s = await setup(t, { typing: (_, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    }) });
    await s.receive(dm(2));
    await s.advance(1300);
    if (stop === "abort") s.engine.abortPending();
    else if (stop === "drain") s.engine.stopAccepting();
    else s.listener.abort();
    assert.equal(s.hints[0].signal.aborted, true);
    await s.advance(12000);
    assert.equal(s.hints.length, 1);
  });
}

test("a refused hint never prevents a real reply, makes noise, or retries", async t => {
  const s = await setup(t, { typing: async () => { throw new TelegramError(429, 30_000); } });
  await s.receive(dm(2));
  await s.advance(1300);
  await s.advance(4000);
  s.work.resolve("ok");
  await s.engine.drain();
  assert.deepEqual(s.sent, ["ok"]);
  assert.equal(s.hints.length, 1);
  assert.doesNotMatch(s.log.join(" "), /429|typing|slow down|failed/i);
});

test("an unavailable typing consent snapshot must not interrupt polling or sending", async t => {
  const s = await setup(t);
  t.mock.method(s.inbox, "subscription", () => { throw new Error("unavailable"); }, { times: 1 });
  await s.receive(dm(2));
  await s.advance(1500);
  s.work.resolve("ok");
  await s.engine.drain();
  assert.equal(s.hints.length, 0);
  assert.deepEqual(s.sent, ["ok"]);
  assert.doesNotMatch(s.log.join(" "), /polling interrupted/);
});

for (const busy of [true, false]) {
  test("typing ends when the harness " + (busy ? "leaves work pending" : "fails"), async t => {
    const s = await setup(t, { noRetry: busy });
    await s.receive(dm(2));
    await s.advance(1300);
    s.work.reject(busy ? new TurnPendingError() : new Error("offline"));
    await s.engine.drain();
    assert.equal(s.hints[0].signal.aborted, true);
    await s.advance(8000);
    assert.equal(s.hints.length, 1);
    assert.equal(s.inbox.unfinished().length, busy ? 1 : 0);
    assert.equal(s.sent.length, busy ? 0 : 1);
  });
}

test("Bot API typing posts only the action and topic, backs off on 429 and never paces actual replies", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const calls: [string, object][] = [];
  const api = new TelegramApi("123:fixture", async (url, init) => {
    calls.push([String(url).split("/").pop()!, JSON.parse(String(init?.body))]);
    if (calls.length === 1) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 12 } });
    if (String(url).endsWith("/sendChatAction")) return Response.json({ ok: true, result: true });
    return Response.json({ ok: true, result: { chat: { id: 411 }, message_id: 2, message_thread_id: 13 } });
  });
  const target = { chatId: "411", topicId: 13 }, signal = new AbortController().signal;
  await assert.rejects(api.typing(target, signal), { code: 429 });
  t.mock.timers.tick(11_999);
  await api.typing(target, signal);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await api.typing(target, signal);
  await api.send(target, "done", signal);
  await api.typing(target, signal);
  assert.deepEqual(calls[0], ["sendChatAction", { action: "typing", chat_id: "411", message_thread_id: 13 }]);
  assert.deepEqual(calls.map(c => c[0]), ["sendChatAction", "sendChatAction", "sendMessage"]);
});

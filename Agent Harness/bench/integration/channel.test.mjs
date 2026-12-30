// Run with npm run test:channels from Agent Harness (Node 24). Real HTTP and SQLite on both
// sides, one simulated transport, no account, model, internet access or existing workspace data.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { InteractionEngine } from "../../../Interaction Interface/src/engine.ts";
import { HttpHarnessRelay } from "../../../Interaction Interface/src/harness.ts";
import { ConversationStore } from "../../../Interaction Interface/src/store.ts";
import { TelegramMessagingProvider } from "../../../Interaction Interface/src/telegram.ts";
import { WhatsAppStore } from "../../../Interaction Interface/src/whatsappStore.ts";
import { runOutbox } from "../../../Interaction Interface/src/outbox.ts";

process.env.VITEST = "1";
const { FIXED_NOW, testRuntime } = await import("../../server/tests/helpers.ts");
const { config } = await import("../../server/src/config.ts");
const { createApp } = await import("../../server/src/app.ts");
const { MockLLMClient } = await import("../../server/src/llm/mockLlmClient.ts");
const act = (intent, person, text) => ({
  topic: "chat", acts: [{ intent, text, person, answer: text === "yes" ? "yes" : "none", task: "", change: "none", due: "" }],
});

async function fixture(t, channel, contacts) {
  let now = +FIXED_NOW;
  const key = "fixture-only", businessToken = "fixture-business";
  const dir = mkdtempSync(join(tmpdir(), "along-transport-"));
  const rt = testRuntime(new MockLLMClient([]), {
    config: {
      staffChannel: channel, dbPath: join(dir, "harness.sqlite"),
      imessage: { ...config.imessage, contacts, contactsOnly: true, relay: "instant", apiKey: key },
      business: { ...config.business, enabled: true, email: "mock", browser: "fixture", apiToken: businessToken },
    },
    interpreter: { interpret: async ({ text }) => text === "yes" ? act("answer_request", "Maya", text)
      : /off/.test(text) ? act("ask_person", "the manager", text) : act("pass_message", "Maya", "bring milk") },
    clock: () => new Date(now),
  });
  const server = createApp(rt).listen(0, "127.0.0.1");
  await once(server, "listening");
  const store = new ConversationStore(join(dir, "listener.sqlite"), { keepContext: false });
  const base = "http://127.0.0.1:" + server.address().port;
  let drop = false;
  const reports = [];
  const relay = new HttpHarnessRelay(base, key, async (url, init) => {
    assert.equal(new URL(url).origin, base);
    if (url.endsWith("/result")) {
      reports.push(JSON.parse(init.body));
      if (drop) { drop = false; throw new Error("lost delivery report"); }
    }
    return fetch(url, init);
  }, 8000, "harness", businessToken);
  const engine = new InteractionEngine(store, { mode: "harness", harness: relay }, () => {});
  const controller = new AbortController(), cleanup = [];
  const until = async (check, label) => {
    const deadline = Date.now() + 8000;
    while (!check()) {
      if (Date.now() > deadline) assert.fail(label);
      await wait(10);
    }
  };
  t.after(async () => {
    controller.abort();
    await Promise.all(cleanup.map((fn) => fn()));
    await engine.drain();
    await new Promise((done) => server.close(done));
    rt.db.close(); store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    rt, relay, store, engine, controller, cleanup, reports, until, dropReport: () => { drop = true; },
    advance: (minutes) => { now += minutes * 60_000; }, timestamp: () => new Date(now).toISOString(),
    statuses: () => rt.db.prepare("SELECT status FROM outbox ORDER BY id").all().map((row) => row.status),
  };
}

test("Telegram group, topic, asynchronous reminder, lost receipt and private approval round-trip", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t, "telegram", "tg:411=crunch-manager,tg:422=crunch-employee");
  const queue = [], sends = [], log = [], started = Promise.withResolvers();
  const transport = {
    connect: async () => ({ id: "123", username: "alongshop_bot", seesGroups: true, connectedAt: Date.parse(f.timestamp()) }),
    updates: async (_offset, signal) => {
      started.resolve();
      while (!queue.length) await wait(5, undefined, { signal });
      return queue.splice(0);
    },
    send: async (to, text) => { sends.push({ ...to, text }); return { id: String(700 + sends.length), date: f.timestamp() }; },
  };
  const inbox = f.store.telegramInbox();
  const provider = new TelegramMessagingProvider(transport, inbox, {
    contacts: new Map([["411", "crunch-manager"], ["422", "crunch-employee"]]), groupIds: new Set(["-997"]),
    wakeWord: "along", outbox: f.relay, outboxEveryMs: 25,
  }, (line) => log.push(line));
  provider.onMessage((item) => f.engine.receive(item));
  const run = provider.start(f.controller.signal);
  f.cleanup.push(() => run);
  await started.promise;
  let seq = 0;
  const text = async (from, body, topic, id) => {
    const n = ++seq;
    queue.push({
      update_id: n,
      message: {
        from: { id: from, is_bot: false }, chat: topic ? { type: "supergroup", id: -997 } : { type: "private", id: from },
        ...(topic ? { is_topic_message: true, message_thread_id: topic } : {}), message_id: id ?? n,
        date: Date.parse(f.timestamp()) / 1000, text: body,
      },
    });
    await f.until(() => inbox.offset() > n && inbox.unfinished().length === 0, "turn did not finish");
    await f.engine.drain();
  };
  await text(411, "/start"); await text(422, "/start");
  await text(422, "great, see you tomorrow", 99);
  await text(199, "@alongshop_bot remind us in 1 minute to leave", 99);
  assert.equal(sends.length, 2);
  await text(411, "what time do we open on Saturday?", 99);
  assert.match(sends.at(-1).text, /Sat.*9am/);
  assert.equal(sends.at(-1).topicId, 99);
  await text(411, "/remind@alongshop_bot us in 1 minute to open up", 99, 333);
  await text(411, "/remind@alongshop_bot us in 1 minute to open up", 99, 333);
  assert.equal(sends.length, 4);
  assert.deepEqual(f.statuses(), ["scheduled"]);
  // No incoming update triggers the next two operations.
  f.dropReport(); f.advance(1);
  await f.until(() => log.some((s) => /report the result/.test(s)), "proactive delivery not attempted");
  assert.deepEqual(sends.at(-1), { chatId: "-997", topicId: 99, text: "Reminder from Alex: open up" });
  f.advance(4);
  await f.until(() => f.statuses()[0] === "sent", "original receipt was not recovered");
  assert.equal(f.reports[0].deliveryId, f.reports[1].deliveryId);
  assert.deepEqual(f.reports.map((r) => r.attempt), [1, 2]);
  assert.equal(sends.length, 5);
  await text(422, "can I take Friday off?");
  await f.until(() => f.statuses()[1] === "sent", "manager did not receive question");
  assert.equal(sends.filter((m) => m.chatId === "411" && /Maya asks/.test(m.text)).length, 1);
  await text(411, "yes");
  await f.until(() => f.statuses()[2] === "sent", "employee did not receive decision");
  assert.equal(sends.filter((m) => m.chatId === "422" && /Alex said yes/.test(m.text)).length, 1);
  assert.equal(sends.some((m) => m.chatId === "-997" && /Friday/.test(m.text)), false);
  assert.equal(f.rt.db.prepare("SELECT count(*) n FROM approved_time_off").get().n, 1);
  await text(411, "@alongshop_bot ask Maya if she can cover my Friday shift", 99);
  await f.until(() => f.statuses()[3] === "sent", "private shift question did not arrive");
  await text(422, "yeah I can do it");
  await f.until(() => f.statuses()[4] === "sent", "private shift reply did not arrive");
  assert.equal(sends.filter((m) => m.chatId === "411" && /Maya said yes.*cover my shift/i.test(m.text)).length, 1);
  assert.equal(sends.some((m) => m.chatId === "-997" && /Maya said yes/.test(m.text)), false);
  assert.equal(f.rt.db.prepare("SELECT count(*) n FROM schedule_drafts").get().n, 0);
  const beforeBooking = sends.length;
  await text(422, "book Nina Patel for a haircut tomorrow at 3pm for 45 minutes");
  await f.until(() => f.statuses()[5] === "sent", "booking review alert did not arrive");
  const bookingReplies = sends.slice(beforeBooking);
  assert.equal(bookingReplies.length, 2);
  assert.match(bookingReplies.find((m) => m.chatId === "422")?.text ?? "", /pending/i);
  assert.deepEqual(bookingReplies.filter((m) => m.chatId === "411"), [
    { chatId: "411", text: "Booking request #1 needs review. Text “booking #1” for details." },
  ]);
  assert.equal(f.rt.db.prepare("SELECT count(*) n FROM channel_messages WHERE text LIKE '%Nina%'").get().n, 0);
  assert.equal(log.some((line) => /Nina|Friday|Alex|Maya|checkout/i.test(line)), false);
});

for (const channel of ["imessage", "whatsapp"]) {
  test(channel + " authenticated relay has a single path for delivery even on redelivery", { timeout: 15_000 }, async (t) => {
    const manager = "+14155550901", employee = "+14155550902";
    const f = await fixture(t, channel, manager + "=crunch-manager," + employee + "=crunch-employee");
    const direct = [], proactive = [];
    const incoming = {
      message: {
        direction: "inbound", text: "tell Maya bring milk", messageId: "001", timestamp: f.timestamp(),
        provider: channel === "whatsapp" ? channel : "photon", conversationId: channel + ":" + manager, senderId: manager, chatType: "dm",
      },
      send: async (text) => {
        direct.push(text);
        return { status: "accepted", message: { ...incoming.message, text, direction: "outbound", messageId: "reply" } };
      },
      sendTo: async () => { direct.push("unexpected inline relay"); return "failed"; },
    };
    for (let i = 0; i < 12; i++) f.engine.receive(incoming);
    await f.engine.drain();
    assert.equal(direct.length, 1);
    assert.match(direct[0], /Queued for Maya/);
    assert.deepEqual(f.statuses(), ["scheduled"]);
    const whatsapp = channel === "whatsapp" ? new WhatsAppStore(":memory:") : undefined;
    const stop = runOutbox({
      outbox: f.relay, receipts: whatsapp?.receipts ?? f.store.photonOutbox(),
      ready: () => true, everyMs: 25,
      send: async (item) => { proactive.push([item.toPhone, item.text]); return "accepted"; },
    }, f.controller.signal, () => {});
    f.cleanup.push(async () => { await stop(); whatsapp?.close(); });
    await f.until(() => f.statuses()[0] === "sent", "delivery not settled");
    assert.deepEqual(proactive, [[employee, 'Alex says: "bring milk"']]);
  });
}

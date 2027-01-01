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
import { TelegramApi } from "../../../Interaction Interface/src/telegramApi.ts";
import { WhatsAppStore } from "../../../Interaction Interface/src/whatsappStore.ts";
import { runOutbox } from "../../../Interaction Interface/src/outbox.ts";

process.env.VITEST = "1";
const { FIXED_NOW, testRuntime, seedOf } = await import("../../server/tests/helpers.ts");
const { config } = await import("../../server/src/config.ts");
const { createApp } = await import("../../server/src/app.ts");
const { MockLLMClient } = await import("../../server/src/llm/mockLlmClient.ts");
const act = (intent, person, text) => ({
  topic: "chat", acts: [{ intent, text, person, answer: text === "yes" ? "yes" : "none", task: "", change: "none", due: "" }],
});

async function fixture(t, channel, contacts, onboarding = false) {
  let now = +FIXED_NOW;
  const key = "fixture-only", businessToken = "fixture-business";
  const dir = mkdtempSync(join(tmpdir(), "along-transport-"));
  const seed = structuredClone(seedOf("crunch-tutor"));
  seed.employees = seed.employees.slice(0, 1);
  seed.testUsers = seed.testUsers.slice(0, 1);
  seed.accessLevels = { "ct-owner": "owner" };
  seed.contacts = [];
  const rt = testRuntime(new MockLLMClient([]), {
    ...(onboarding ? { companySeeds: [seed] } : {}),
    config: {
      telegramRoster: onboarding ? "crunch-tutor" : undefined, staffChannel: channel, dbPath: join(dir, "harness.sqlite"),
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

test("Telegram skips paused occurrences, keeps the series, and resumes at the next scheduled time", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t, "telegram", "tg:411=crunch-manager");
  const inbox = f.store.telegramInbox(), queue = [], sent = [];
  const contacts = new Map([["411", "crunch-manager"]]);
  let pollOutbox = true, seq = 0;
  const outbox = {
    claimOutbox: (signal, channel) => pollOutbox ? f.relay.claimOutbox(signal, channel) : Promise.resolve([]),
    reportOutbox: f.relay.reportOutbox.bind(f.relay),
  };
  const provider = new TelegramMessagingProvider({
    connect: async () => ({ id: "123", username: "alongshop_bot", seesGroups: true, connectedAt: Date.parse(f.timestamp()) }),
    updates: async (_offset, signal) => {
      while (!queue.length) await wait(5, undefined, { signal });
      return queue.splice(0);
    },
    send: async (_target, text, _signal, permitted) => {
      assert.notEqual(permitted?.(), false);
      sent.push(text);
      return { id: String(700 + sent.length), date: f.timestamp() };
    },
  }, inbox, { contacts, groupIds: new Set(), wakeWord: "along", outbox, outboxEveryMs: 10 }, () => {});
  provider.onMessage((item) => f.engine.receive(item));
  const run = provider.start(f.controller.signal);
  f.cleanup.push(() => run);
  const text = async (body) => {
    const id = ++seq;
    queue.push({ update_id: id, message: {
      from: { id: 411, is_bot: false }, chat: { type: "private", id: 411 }, message_id: id,
      date: Date.parse(f.timestamp()) / 1000, text: body,
    } });
    await f.until(() => inbox.offset() > id && inbox.unfinished().length === 0, "turn did not finish");
    await f.engine.drain();
  };
  const reminders = () => sent.filter(item => /^Reminder: check the front desk/.test(item));
  const schedule = () => f.rt.db.prepare("SELECT status, send_at, series_id FROM outbox ORDER BY id").all();
  await text("/start");
  await text("remind me every day at 11am to check the front desk");
  assert.match(sent.at(-1), /Reminder 1/);
  await text("remind me in 2 hours to check the thermostat");
  await text("/stop");
  f.dropReport();
  f.advance(60);
  await f.until(() => f.reports.some(report => report.status === "paused"), "paused occurrence was claimed");
  f.advance(4);
  await f.until(() => schedule().filter(row => row.status === "cancelled").length === 1, "replayed pause receipt did not settle");
  assert.deepEqual(schedule().map(row => row.status), ["cancelled", "scheduled", "scheduled"]);
  assert.equal(f.reports.filter(report => report.status === "paused").length, 2);
  assert.equal(reminders().length, 0);
  assert(!sent.includes("Reminder: check the thermostat"));
  assert.deepEqual(schedule().slice(-1), [{ status: "scheduled", send_at: "2026-11-19T19:00:00.000Z", series_id: 1 }]);

  // Resume before claiming the occurrence that came due during the pause.
  pollOutbox = false;
  f.advance(24 * 60);
  await text("/start");
  pollOutbox = true;
  await f.until(() => schedule().filter(row => row.status === "cancelled").length === 2, "resume replayed an elapsed occurrence");
  assert.equal(schedule()[1].status, "failed");
  assert(!sent.some(item => item.includes("check the thermostat") && item.startsWith("Reminder:")));
  assert.equal(reminders().length, 0);
  assert.deepEqual(schedule().slice(-1), [{ status: "scheduled", send_at: "2026-11-20T19:00:00.000Z", series_id: 1 }]);

  f.advance(24 * 60 - 4);
  await f.until(() => f.statuses().includes("sent"), "next occurrence did not deliver after resume");
  assert.deepEqual(reminders(), ["Reminder: check the front desk"]);
  await text("/stop");
  contacts.delete("411");
  f.advance(24 * 60);
  await f.until(() => schedule().at(-1)?.status === "failed", "removed recipient did not fail the claim");
  assert.deepEqual(reminders(), ["Reminder: check the front desk"]);
  assert(!schedule().some(row => row.status === "scheduled"));
});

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

test("Telegram task alerts respect a pause that ended before the next poll", { timeout: 15_000 }, async (t) => {
  const f = await fixture(t, "telegram", "tg:411=crunch-manager");
  const inbox = f.store.telegramInbox(), updates = [], sent = [];
  const contacts = new Map([["411", "crunch-manager"]]);
  let seq = 0, polling = false;
  const provider = new TelegramMessagingProvider({
    connect: async () => ({ id: "123", username: "alongshop_bot", seesGroups: true, connectedAt: Date.parse(f.timestamp()) }),
    updates: async (_offset, signal) => {
      while (!updates.length) await wait(5, undefined, { signal });
      return updates.splice(0);
    },
    send: async (target, text, _signal, permitted) => {
      assert.notEqual(permitted?.(), false);
      sent.push({ target, text });
      return { id: String(800 + sent.length), date: f.timestamp() };
    },
  }, inbox, { contacts, groupIds: new Set(), wakeWord: "along", outboxEveryMs: 10,
    outbox: {
      claimOutbox: (signal, channel) => polling ? f.relay.claimOutbox(signal, channel) : Promise.resolve([]),
      reportOutbox: f.relay.reportOutbox.bind(f.relay),
    },
  }, () => {});
  provider.onMessage(item => f.engine.receive(item));
  const run = provider.start(f.controller.signal);
  f.cleanup.push(() => run);
  const dm = async (text) => {
    const id = ++seq;
    updates.push({ update_id: id, message: { from: { id: 411, is_bot: false }, chat: { type: "private", id: 411 },
      message_id: id, date: Date.parse(f.timestamp()) / 1000, text } });
    await f.until(() => inbox.offset() > id && inbox.unfinished().length === 0, "DM did not finish");
    await f.engine.drain();
  };
  const actor = await f.rt.resolveActor("crunch-manager");
  const ctx = f.rt.serviceContext(actor);
  const tasks = f.rt.services.tickets;
  const create = async title => (await tasks.createTicket(ctx, { title, assignee: "Alex Morgan", assigneeEmployeeId: actor.employeeId })).ticket;
  const first = await create("Review the logs"), second = await create("Close the front desk");
  const notifications = () => sent.filter(item => item.text.startsWith("Task alert "));
  await dm("/start");
  await dm(`Let me know when task #${first.id} is done`);
  assert.match(sent.at(-1).text, /^Alert 1 is set/);
  await dm(`Let me know when task #${second.id} is done`);
  assert.match(sent.at(-1).text, /^Alert 2 is set/);
  await dm("/stop");
  f.advance(1);
  await tasks.updateTicket(ctx, { ticketId: first.id, status: "done" });
  f.advance(1);
  await dm("/start");
  await tasks.updateTicket(ctx, { ticketId: first.id, title: "Logs reviewed" });
  polling = true;
  await f.until(() => f.statuses()[0] === "failed", "paused alert was not skipped");
  assert.deepEqual(notifications(), []);
  f.advance(1);
  await tasks.updateTicket(ctx, { ticketId: second.id, status: "done" });
  await f.until(() => f.statuses()[1] === "sent", "new event after resuming did not reach the requester");
  const [delivered, ...rest] = notifications();
  assert.equal(delivered.target.chatId, "411");
  assert.equal(delivered.text, `Task alert 2 · Task #${second.id} is done.`);
  assert.deepEqual(rest, []);
});

test("Telegram manager files, caption questions and approved proposals survive redelivery in the original DM topic",
  { timeout: 15_000 }, async (t) => {
    const f = await fixture(t, "telegram", "tg:411=crunch-manager,tg:422=crunch-employee,tg:433=cafe-manager");
    const inbox = f.store.telegramInbox(), queue = [], downloads = [], replies = [], log = [];
    const contents = { budget: "Budget notes for spring. The total is $84.", notes: "Maya: Order printer paper", bad: "Not a PDF" };
    // Use the listener's real getFile and streaming code with an in-memory Bot API transport.
    const api = new TelegramApi("123:fixture", async (url, init) => {
      if (url.endsWith("/getFile")) {
        const id = JSON.parse(init.body).file_id;
        downloads.push(id);
        return Response.json({ ok: true, result: { file_path: `documents/${id}.txt` } });
      }
      const id = /documents\/(\w+)\.txt$/.exec(url)[1];
      return new Response(contents[id]);
    });
    const provider = new TelegramMessagingProvider({
      connect: async () => ({ id: "123", username: "alongshop_bot", seesGroups: true, connectedAt: Date.parse(f.timestamp()) }),
      updates: async (_, signal) => {
        while (!queue.length) await wait(5, undefined, { signal });
        return queue.splice(0);
      },
      downloadFile: (id, signal) => api.downloadFile(id, signal),
      send: async (to, text) => { replies.push({ ...to, text }); return { id: String(700 + replies.length), date: f.timestamp() }; },
    }, inbox, {
      contacts: new Map([["411", "crunch-manager"], ["422", "crunch-employee"], ["433", "cafe-manager"]]), groupIds: new Set(), wakeWord: "along",
    }, line => log.push(line));
    provider.onMessage(item => f.engine.receive(item));
    const run = provider.start(f.controller.signal);
    f.cleanup.push(() => run);
    let seq = 0;
    const send = async (body, { id, user = 411, topic = 13 } = {}) => {
      const n = ++seq, before = replies.length;
      queue.push({ update_id: n, message: {
        ...body, from: { id: user, is_bot: false }, chat: { type: "private", id: user },
        is_topic_message: true, message_thread_id: topic, message_id: id ?? n, date: Date.parse(f.timestamp()) / 1000,
      } });
      await f.until(() => inbox.offset() > n && !inbox.unfinished().length, "upload or approval did not finish");
      await f.engine.drain();
      if (replies.length === before) return;
      assert.equal(replies.length, before + 1);
      assert.equal(replies.at(-1).topicId, topic);
      assert.equal(replies.at(-1).chatId, String(user));
      return replies.at(-1).text;
    };
    const doc = (file_id, file_name, caption) => ({ document: { file_id, file_name }, caption });
    const budget = doc("budget", "Café 30%.txt", "What is the total?");
    assert.equal(await send(budget, { user: 422 }), undefined);
    assert.match(await send(budget, { user: 433 }), /Saved Café 30%\.txt/);
    assert.match(await send(budget), /Saved Café 30%\.txt[\s\S]*\$84[\s\S]*Line 1/);
    assert.match(await send(doc("bad", "Bad.pdf")), /PDF header/i);
    assert.match(await send(doc("skip", "Archive.zip")), /named PDF/i);

    const notes = doc("notes", "Handoff.txt", "Propose tasks from this file");
    const proposal = await send(notes, { id: 111 });
    assert.match(proposal, /Nothing created yet[\s\S]*Maya.*Order printer paper/i);
    const command = proposal.match(/APPROVE [0-9A-F]{32}/)[0];
    // Replaying Telegram's update is silent. A lost harness response also recovers the exact same approval.
    assert.equal(await send(notes, { id: 111 }), undefined);
    const retry = await f.relay.uploadTelegram({
      provider: "telegram", chatType: "dm", senderId: "tg:411", conversationId: "telegram:123:411:topic:13", messageId: "411:111",
    }, { name: notes.document.file_name, caption: notes.caption, bytes: Buffer.from(contents.notes) }, f.controller.signal);
    assert.equal(retry, proposal);
    assert.deepEqual(downloads, ["budget", "budget", "bad", "notes"]);
    assert.deepEqual(f.rt.db.prepare("SELECT company_id, count(*) AS n FROM business_artifacts GROUP BY company_id ORDER BY company_id").all(),
      [{ company_id: "crunch-tutor", n: 2 }, { company_id: "harbor-lane-cafe", n: 1 }]);
    assert.equal(f.rt.db.prepare("SELECT count(*) AS n FROM tool_approvals").get().n, 1);
    const tickets = () => f.rt.db.prepare("SELECT title, assignee_employee_id FROM tickets").all();
    assert.match(await send({ text: command }, { topic: 14 }), /no pending action/i);
    assert.deepEqual(tickets(), []);
    await send({ text: command }, { id: 112 });
    assert.equal(await send({ text: command }, { id: 112 }), undefined);
    assert.match(await send({ text: command }), /no pending action/i);
    assert.deepEqual(tickets(), [{ title: "Order printer paper", assignee_employee_id: "ct-t1" }]);
    assert.doesNotMatch(log.join(" "), /\$84|Café|paper|APPROVE|fixture/);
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

test("Telegram onboarding from the real listener to a private, approved employee profile", async (t) => {
  const f = await fixture(t, "telegram", "tg:411=crunch-manager", true);
  const queue = [], replies = [];
  const provider = new TelegramMessagingProvider({
    connect: async () => ({ id: "123", username: "alongshop_bot", seesGroups: true, connectedAt: Date.now() - 5000 }),
    updates: async (_, signal) => {
      while (!queue.length) await wait(5, undefined, { signal });
      return queue.splice(0);
    },
    send: async (to, text) => { replies.push({ to, text }); return { id: String(700 + replies.length), date: f.timestamp() }; },
  }, f.store.telegramInbox(), { contacts: new Map([["411","crunch-manager"]]), groupIds: new Set(),
    wakeWord: "along", team: f.relay }, () => {});
  provider.onMessage(item => f.engine.receive(item));
  const run = provider.start(f.controller.signal);
  f.cleanup.push(() => run);
  let seq = 0;
  const send = async (id, text) => {
    const n = replies.length;
    queue.push({ update_id: ++seq, message: { from: { id, first_name: "Rishabh", is_bot: false },
      chat: { type: "private", id }, message_id: seq, date: Math.floor(Date.now()/1000)+2, text } });
    await f.until(() => replies.length > n, "missing reply to " + text);
    assert.equal(replies.at(-1).to.chatId, String(id));
    return replies.at(-1).text;
  };
  assert.match(await send(411,"How many employees do we have?"), /only person/);
  assert.match(await send(422,"/onboard"), /Rishabh/);
  assert.match(await send(422,"yes"), /job title/);
  assert.match(await send(422,"Manager"), /non-management/);
  await send(422,"Tutor");
  await send(422,"Math, English");
  assert.match(await send(422,"Mon-Fri 18-09"), /Try/);
  await send(422,"Mon-Fri 15-19");
  assert.match(await send(422,"20"), /max 20/);
  const code = (await send(422,"save")).match(/\/add [A-F0-9]{10}/)[0];
  assert.match(await send(422,code), /Only the linked manager/);
  assert.match(await send(411,code), /Added Rishabh/);
  assert.match(await send(411,code), /already used/);
  assert.match(await send(422,"/start"), /Hi Rishabh/);
  assert.match(await send(411,"Who's on my team?"), /2.*Rishabh/);
  const emp = await f.rt.services.identities.resolvePhone("tg:422");
  assert.equal(emp.role,"employee");
  const people = await f.rt.services.employees.listEmployees(f.rt.serviceContext(emp));
  assert.equal(people.find(p => p.name === "Rishabh").availability.length,5);
  assert.doesNotMatch(JSON.stringify(await f.rt.services.companyProfile.getCompanyProfile(f.rt.serviceContext(emp))), /10 employees|8 tutors|Administrative Coordinator/);
  assert.match(await send(411, "remind Rishabh in 2 minutes to unlock the door"), /Rishabh/);
  f.advance(2);
  const jobs = await f.relay.claimOutbox(f.controller.signal, "telegram");
  assert.equal(jobs[0].toTelegramUserId,"422");
  assert.match(await send(411, "/remove 422"), /Removed/);
  assert.equal(await f.rt.services.identities.resolvePhone("tg:422"),null);
  assert.match(await send(411,"Who's on my team?"), /only person/);
});

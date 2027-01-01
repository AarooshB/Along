import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { InteractionEngine } from "../src/engine.ts";
import { HttpHarnessRelay } from "../src/harness.ts";
import { MAX_ATTACHMENT_BYTES } from "../src/messaging.ts";
import { ConversationStore } from "../src/store.ts";
import { readTelegramMessage, TelegramMessagingProvider } from "../src/telegram.ts";
import { TelegramApi, TelegramError, type TelegramTarget, type TelegramTransport } from "../src/telegramApi.ts";

const token = "123:fixture-only-bot";
const bot = { id: "123", username: "along_bot", seesGroups: true, connectedAt: 1777147100_000 };
const opts = { contacts: new Map([["411", "crunch-manager"], ["422", "crunch-employee"]]), groupIds: new Set(["-200"]), wakeWord: "along" };
const dm = { date: 1777147200, message_id: 5, chat: { type: "private", id: 411 }, from: { id: 411, is_bot: false },
  message_thread_id: 13, is_topic_message: true };
const document = { file_id: "file-reference", file_name: "Café 30%.pdf", file_size: 12 };
const upload = { ...dm, document, caption: "What is the total in €?" };
const read = (input: unknown) => readTelegramMessage(input, bot, opts);

test("only original private messages from linked accounts are candidates for upload", () => {
  for (const extra of [
    { chat: { type: "supergroup", id: -200 } }, { forward_origin: {} }, { via_bot: {} }, { edit_date: 1 },
    { from: { id: 911, is_bot: false }, chat: { type: "private", id: 911 } },
    { text: "/start" }, { message_thread_id: -2 },
  ]) assert.equal(read({ ...upload, ...extra }), undefined);
  const item = read({ ...upload, caption: "/stop" })!;
  assert.deepEqual(item.attachment, { name: document.file_name, fileId: document.file_id, caption: "/stop" });
  assert.equal(item.message.text, "[Telegram file]");
  for (const extra of [
    { document: { ...document, file_size: MAX_ATTACHMENT_BYTES + 1 } }, { caption: "a".repeat(401) },
    { document: { ...document, file_name: "budget.xlsm" } }, { document: { ...document, file_name: "../memo.txt" } },
  ]) assert.ok("error" in read({ ...upload, ...extra })!.attachment!);
});

test("checks the current manager role and business availability before attempting any Telegram download", async t => {
  const item = readTelegramMessage(upload, bot, { ...opts, contacts: new Map([["411", "willow-owner"]]) });
  assert.ok(item?.attachment);
  for (const status of [204, 403, 404, 401, 200]) {
    const store = new ConversationStore(":memory:", { keepContext: false });
    t.after(() => store.close());
    const events: string[] = [];
    const harness = new HttpHarnessRelay("http://fixture", "channel", async (_url, init) => {
      events.push(init!.method!);
      if (init?.method === "HEAD") {
        assert.deepEqual(init.headers, {
          authorization: "Bearer channel", "x-along-business-token": "business",
          "x-telegram-user-id": "411", "x-telegram-message-id": "411%3A5", "x-telegram-conversation-id": "telegram%3A123%3A411%3Atopic%3A13",
        });
        assert.equal(init.body, undefined);
        return new Response(null, { status });
      }
      return Response.json({ reply: "Saved." });
    }, 1000, "harness", "business");
    const engine = new InteractionEngine(store, { mode: "harness", harness }, () => {});
    engine.receive({
      message: item.message, isCurrent: () => true,
      readFile: async () => { events.push("download"); return { name: "test.txt", bytes: Buffer.from("test") }; },
      send: async () => { events.push("send"); return { status: "failed" }; },
    });
    await engine.drain();
    assert.deepEqual(events, status === 204 ? ["HEAD", "download", "POST", "send"] : ["HEAD"]);
  }
});

test("chooses the largest usable Telegram photo and gives it a stable JPG name", () => {
  const photo = [
    { file_id: "tiny", width: 80, height: 60 }, { file_id: "large", width: 800, height: 600 },
    { file_id: "huge", width: 1200, height: 900, file_size: MAX_ATTACHMENT_BYTES + 1 },
  ];
  assert.deepEqual(read({ ...dm, photo })!.attachment, { name: "photo-5.jpg", fileId: "large" });
});

test("downloads only the returned Telegram file path, without exposing tokens on failures", async () => {
  const signal = new AbortController().signal;
  let path = "documents/file_4.pdf", requests = 0;
  const api = new TelegramApi(token, async (url, init) => {
    requests++;
    assert.equal(init?.redirect, "error");
    if (String(url).endsWith("/getFile")) {
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { file_id: "file-reference" });
      return Response.json({ ok: true, result: { file_path: path, file_size: 3 } });
    }
    assert.equal(init?.method, "GET");
    assert.equal(url, "https://api.telegram.org/file/bot" + token + "/" + path);
    if (requests > 2) throw new Error(String(url));
    return new Response("abc");
  });
  assert.equal((await api.downloadFile("file-reference", signal)).toString(), "abc");
  await assert.rejects(api.downloadFile("file-reference", signal), (error: TelegramError) =>
    error.code === 0 && !String(error).includes(token));
  path = "https://other.invalid/a.pdf";
  await assert.rejects(api.downloadFile("file-reference", signal), TelegramError);
  assert.equal(requests, 5);
});

test("enforces the 5 MiB bound on metadata, announced bytes and streamed bytes", async () => {
  for (const stage of ["metadata", "length", "stream"]) {
    let fetched = false;
    const api = new TelegramApi(token, async url => {
      if (String(url).endsWith("/getFile")) return Response.json({ ok: true, result: {
        file_path: "photos/file_1.jpg", file_size: stage === "metadata" ? MAX_ATTACHMENT_BYTES + 1 : undefined,
      } });
      fetched = true;
      if (stage === "length") return new Response("x", { headers: { "content-length": String(MAX_ATTACHMENT_BYTES + 1) } });
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(new Uint8Array(MAX_ATTACHMENT_BYTES)); c.enqueue(new Uint8Array(1)); c.close();
      } }));
    });
    await assert.rejects(api.downloadFile("ref", new AbortController().signal), { code: 413 });
    assert.equal(fetched, stage !== "metadata");
  }
});

test("only forwards handled upload replies and never sends bytes through the manager or group relay", async () => {
  const message = read(upload)!.message;
  const file = { name: "test.txt", bytes: Buffer.from("test") };
  const signal = new AbortController().signal;
  let status = 200, calls = 0;
  const request: typeof fetch = async () => { calls++; return Response.json({ reply: "Parsed reply" }, { status }); };
  const relay = new HttpHarnessRelay("http://fixture", "channel", request);
  const manager = new HttpHarnessRelay("http://fixture", "channel", request, 1000, "agenttest1");
  assert.equal(await manager.uploadTelegram(message, file, signal), null);
  assert.equal(await relay.uploadTelegram({ ...message, chatType: "group" }, file, signal), null);
  assert.equal(await relay.uploadTelegram({ ...message, provider: "imessage" }, file, signal), null);
  assert.equal(calls, 0);
  for (status of [200, 400, 413, 415]) assert.equal(await relay.uploadTelegram(message, file, signal), "Parsed reply");
  for (status of [401, 403, 404]) assert.match((await relay.uploadTelegram(message, file, signal))!, /manager account/);
  status = 409;
  assert.equal(await relay.uploadTelegram(message, file, signal), null);
  assert.equal(calls, 8);
});

test("rechecks identity after download and preserves unfinished work across shutdown", async t => {
  for (const interrupted of [false, true]) {
    const store = new ConversationStore(":memory:", { keepContext: false });
    t.after(() => store.close());
    let current = true, finished = false, submitted = false, sent = false;
    const engine = new InteractionEngine(store, { mode: "harness", harness: {
      relay: async () => { submitted = true; return ""; },
      canUploadTelegram: async () => true,
      uploadTelegram: async () => { submitted = true; return ""; },
    } }, () => {});
    engine.receive({
      message: read(upload)!.message,
      isCurrent: () => current,
      readFile: async signal => {
        if (interrupted) engine.abortPending();
        else current = false;
        signal.throwIfAborted();
        return { name: "file.txt", bytes: Buffer.from("text") };
      },
      send: async () => { sent = true; return { status: "failed" }; },
      done: () => { finished = true; },
    });
    await engine.drain();
    assert.equal(submitted, false);
    assert.equal(sent, false);
    assert.equal(finished, !interrupted);
  }
});

test("recovers a queued upload after restart, retries the same receipt and replies once in its topic", { timeout: 5000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "along-telegram-upload-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "listener.db");
  const original = new ConversationStore(path, { keepContext: false });
  const inbox = original.telegramInbox();
  inbox.bindContacts(opts.contacts, bot.connectedAt);
  assert.ok(inbox.accept(bot.id, 1, read(upload)));
  original.close();
  const store = new ConversationStore(path, { keepContext: false });
  t.after(() => store.close());
  const resumed = store.telegramInbox();
  const controller = new AbortController(), log: string[] = [], sent: [TelegramTarget, string][] = [];
  const requests: RequestInit[] = [], urls: string[] = [], downloads: string[] = [];
  const harness = new HttpHarnessRelay("http://fixture", "channel", async (url, init) => {
    if (init?.method === "HEAD") return new Response(null, { status: 204 });
    requests.push(init!);
    urls.push(String(url));
    if (requests.length === 1) return Response.json({ code: "busy" }, { status: 409 });
    if (requests.length === 2) return new Response("", { status: 503 });
    return Response.json({ reply: "Saved and indexed." });
  }, 3500, "harness", "business");
  const engine = new InteractionEngine(store, { mode: "harness", harness }, line => log.push(line));
  const api: TelegramTransport = {
    connect: async () => bot,
    updates: async (offset, signal) => {
      if (offset === 2) return [{ update_id: 2, message: upload }];
      await wait(10_000, undefined, { signal });
      return [];
    },
    downloadFile: async id => { downloads.push(id); return Buffer.from("private data"); },
    send: async (target, text) => { sent.push([target, String(text)]); return { id: "98", date: new Date().toISOString() }; },
  };
  const provider = new TelegramMessagingProvider(api, resumed, opts, line => log.push(line));
  provider.onMessage(item => {
    engine.receive(item);
    void engine.drain().then(() => controller.abort());
  });
  await provider.start(AbortSignal.any([controller.signal, t.signal]));
  assert.deepEqual(resumed.unfinished(), []);
  assert.deepEqual(downloads, [document.file_id]);
  assert.deepEqual(sent, [[{ chatId: "411", topicId: 13 }, "Saved and indexed."]]);
  assert.deepEqual(urls, Array(3).fill("http://fixture/api/channels/imessage/artifacts"));
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(Buffer.from(request.body as Uint8Array).toString(), "private data");
    assert.deepEqual(request.headers, {
      authorization: "Bearer channel", "x-along-business-token": "business", "content-type": "application/octet-stream",
      "x-telegram-user-id": "411", "x-telegram-message-id": "411%3A5", "x-telegram-conversation-id": "telegram%3A123%3A411%3Atopic%3A13",
      "x-artifact-name": encodeURIComponent(document.file_name), "x-artifact-caption": encodeURIComponent(upload.caption),
    });
  }
  assert.deepEqual(store.recentContext("telegram", "telegram:123:411:topic:13"), []);
  assert.doesNotMatch(log.join(" "), /file-reference|private data|Café|total|channel|business/);
});

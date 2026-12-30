import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HttpHarnessRelay, type OutboxMessage } from "../src/harness.ts";
import { OutboxReceipts } from "../src/outbox.ts";

const message: OutboxMessage = {
  id: 1, deliveryId: "00000000-0000-4000-8000-000000000001", attempt: 1, text: "Call the supplier", toPhone: "+14155550123",
};

test("competing workers cannot send twice or settle a live send as uncertain", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "along-concurrent-"));
  const path = join(folder, "db.sqlite");
  const left = new DatabaseSync(path), right = new DatabaseSync(path);
  t.after(() => { left.close(); right.close(); rmSync(folder, { recursive: true, force: true }); });
  const first = new OutboxReceipts(left, "imessage");
  const second = new OutboxReceipts(right, "imessage");
  let calls = 0;
  const release = Promise.withResolvers<"accepted">();
  const send = () => { calls++; return release.promise; };
  const initial = first.deliver(message, send);
  const reissued = { ...message, attempt: 2 };
  assert.equal(await second.deliver(reissued, send), undefined);
  release.resolve("accepted");
  assert.equal(await initial, "accepted");
  assert.equal(await second.deliver(reissued, send), "accepted");
  assert.equal(calls, 1);
});

test("only a definite pre-send retry releases an outbox receipt, including across channels", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const ios = new OutboxReceipts(db, "imessage");
  const whatsapp = new OutboxReceipts(db, "whatsapp");
  let calls = 0;
  assert.equal(await ios.deliver(message, async () => { calls++; return "retry"; }), "retry");
  assert.equal(await ios.deliver(message, async () => { calls++; throw new Error("lost ack"); }), "uncertain");
  assert.equal(await ios.deliver(message, async () => { calls++; return "accepted"; }), "uncertain");
  assert.equal(await whatsapp.deliver(message, async () => { calls++; return "accepted"; }), "accepted");
  assert.equal(calls, 3);
});

test("claim and report preserve channel and delivery identity, rejecting malformed or cross-channel data", async () => {
  const calls: object[] = [];
  const channels: (string | null)[] = [];
  const relay = new HttpHarnessRelay("http://h", "key", async (_, init) => {
    calls.push(JSON.parse(String(init!.body)));
    channels.push(new Headers(init?.headers).get("x-along-channel"));
    const valid = { ...message, channel: "imessage" };
    return Response.json({ messages: [
      valid, message, { ...valid, channel: "whatsapp" }, { ...valid, id: 1.5 }, { ...valid, attempt: 0 },
      { ...valid, deliveryId: "unusable" }, { ...valid, attempt: "2" }, { ...valid, id: -1 },
      { ...valid, deliveryId: undefined }, { ...valid, attempt: undefined },
    ] });
  });
  const { signal } = new AbortController();
  assert.deepEqual(await relay.claimOutbox(signal, "imessage"), [message]);
  await relay.reportOutbox(message.id, "accepted", signal, message.attempt, message.deliveryId, "imessage");
  assert.deepEqual(calls, [{ channel: "imessage" }, { status: "accepted", attempt: 1, deliveryId: message.deliveryId }]);
  assert.deepEqual(channels, [null, "imessage"]);
});

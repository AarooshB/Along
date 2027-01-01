import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { ChannelReceipts } from "../src/channels/receipts";
import { type Channel, OutboxStore } from "../src/channels/outbox";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import type { Interpreter } from "../src/understanding/types";
import { FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

const token = "channel-fixture", sender = "+13105550401";
const msg = {
  channel: "whatsapp", chatType: "dm", sender, conversationId: "whatsapp:" + sender, messageId: "in-1",
  text: "tell Maya the keys are here",
} as const;
let dir: string;
let now: Date;
const clock = () => now;
const runtimes: TestRuntime[] = [];
const servers: ReturnType<ReturnType<typeof createApp>["listen"]>[] = [];

beforeEach(() => {
  now = FIXED_NOW;
  dir = mkdtempSync(join(tmpdir(), "along-channel-workers-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  })));
  for (const rt of runtimes.splice(0)) if (rt.db.open) rt.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

async function worker(gate?: { entered: () => void; release: Promise<void> }, staffChannel?: Channel) {
  const interpret = vi.fn<Interpreter["interpret"]>(async () => {
    gate?.entered();
    await gate?.release;
    return { topic: "chat", acts: [{
      intent: "pass_message", person: "Maya Patel", text: "the keys are here", answer: "none", task: "", change: "none", due: "",
    }] };
  });
  const rt = testRuntime(new MockLLMClient([]), {
    config: {
      dbPath: join(dir, "shared.db"), staffChannel,
      imessage: { ...config.imessage, relay: "instant", apiKey: token, contactsOnly: false, contacts: "" },
    },
    clock, interpreter: { interpret },
  });
  runtimes.push(rt);
  const server = createApp(rt).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise(done => server.once("listening", done));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/channels/imessage/";
  const post = async (path: string, body: object, extra: Record<string, string> = {}, signal?: AbortSignal) => {
    const response = await fetch(base + path, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", ...extra },
      body: JSON.stringify(body), signal,
    });
    return { status: response.status, data: await response.json().catch(() => null), retry: response.headers.get("retry-after") };
  };
  return { rt, interpret, post };
}

describe("independent channel workers sharing SQLite", () => {
  it("returns busy during a live turn and replays the stored outcome when the first response is lost", async () => {
    const entered = barrier(), release = barrier();
    const a = await worker({ entered: entered.resolve, release: release.promise });
    const b = await worker();
    const connection = new AbortController();
    const lost = a.post("inbound", msg, {}, connection.signal).catch(() => "disconnected");
    await entered.promise;
    connection.abort();
    try {
      expect(await lost).toBe("disconnected");
      expect(await b.post("inbound", msg)).toMatchObject({ status: 409, data: { code: "busy" }, retry: "1" });
      expect(await b.post("inbound", { ...msg, text: "changed" })).toMatchObject({ status: 409, data: { code: "conflict" } });
      expect(await b.post("inbound", { ...msg, messageId: "second" })).toMatchObject({ status: 409, data: { code: "busy" } });
      expect(b.interpret).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    const result = await a.post("inbound", msg);
    expect(result.status).toBe(200);
    expect(result.data.reply).not.toMatch(/can.t verify/);
    expect((await b.post("inbound", msg)).data).toEqual(result.data);
    expect(a.interpret).toHaveBeenCalledTimes(1);
    expect(b.interpret).not.toHaveBeenCalled();
    expect(a.rt.db.prepare("SELECT id FROM outbox").all()).toHaveLength(1);
    expect(a.rt.db.prepare("SELECT * FROM channel_active_turns").all()).toHaveLength(0);
  });

  it("does not re-run an interrupted action, including after a failure with a committed side effect", async () => {
    const { rt } = await worker();
    const actor = await rt.resolveActor("crunch-manager");
    const receipts = new ChannelReceipts(rt.db, clock);
    const action = vi.fn(async () => {
      rt.db.prepare("INSERT INTO effects DEFAULT VALUES").run();
      throw new Error("interrupted");
    });
    rt.db.exec("CREATE TABLE effects(id INTEGER PRIMARY KEY)");
    await expect(receipts.run(actor, sender, msg, action)).rejects.toThrow("interrupted");
    const reopened = new ChannelReceipts(rt.db, clock);
    expect((await reopened.run(actor, sender, msg, action)).reply).toMatch(/can.t verify/);
    const group = { ...msg, chatType: "group" as const, conversationId: "room" };
    await expect(receipts.run(actor, sender, group, action)).rejects.toThrow("interrupted");
    expect((await reopened.run(actor, sender, group, action)).reply).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
    expect(rt.db.prepare("SELECT * FROM effects").all()).toHaveLength(2);
  });

  it("renews a slow worker's lease past the original expiration", async () => {
    const { rt } = await worker();
    const actor = await rt.resolveActor("crunch-manager");
    const a = new ChannelReceipts(rt.db, clock), b = new ChannelReceipts(rt.db, clock);
    const entered = barrier(), release = barrier();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const active = a.run(actor, sender, msg, async key => {
      entered.resolve();
      await release.promise;
      const outcome = { sender: { known: true as const, actor, handle: sender }, route: "understood" as const, reply: "done" };
      a.finish(actor.companyId, key, outcome);
      return outcome;
    });
    try {
      await entered.promise;
      for (let tick = 0; tick < 8; tick++) {
        now = new Date(+now + 30_000);
        vi.advanceTimersByTime(30_000);
      }
      await expect(b.run(actor, sender, msg, async () => { throw new Error("unexpected replay"); }))
        .rejects.toThrow(/still running/);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
    await expect(active).resolves.toMatchObject({ reply: "done" });
    expect(rt.db.prepare("SELECT * FROM channel_active_turns").all()).toHaveLength(0);
  });

  it("expires an abandoned claim without re-running it or allowing a late owner to commit", async () => {
    const { rt } = await worker();
    const actor = await rt.resolveActor("crunch-manager");
    const a = new ChannelReceipts(rt.db, clock), b = new ChannelReceipts(rt.db, clock);
    const entered = barrier(), release = barrier();
    const late = a.run(actor, sender, msg, async key => {
      entered.resolve();
      await release.promise;
      const outcome = { sender: { known: true as const, actor, handle: sender }, route: "understood" as const, reply: "late" };
      a.finish(actor.companyId, key, outcome);
      return outcome;
    });
    await entered.promise;
    now = new Date(+now + 30 * 60_000);
    try {
      const second = await b.run(actor, sender, msg, async () => { throw new Error("unexpected replay"); });
      expect(second.reply).toMatch(/can.t verify/);
    } finally {
      release.resolve();
    }
    await expect(late).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("authenticated outbox reports", () => {
  function enqueue(rt: TestRuntime, channel: Channel) {
    return new OutboxStore(rt.db, clock).add({
      companyId: "crunch-tutor", channel, kind: "relay", employeeId: "ct-t1", toName: "Maya",
      text: "Check inventory", sendAt: now, createdByUserId: "crunch-manager", createdByName: "Alex", sourceKey: channel,
    });
  }

  it("requires the exact lease and delivery ID on new rows and permits a repeated matching report", async () => {
    const { rt, post } = await worker();
    const { id, deliveryId } = enqueue(rt, "whatsapp");
    const result = "outbox/" + id + "/result";
    await post("outbox/claim", { channel: "whatsapp" });
    const body = { status: "accepted", attempt: 1, deliveryId };
    expect((await post(result, body, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await post(result, { ...body, attempt: 0 })).status).toBe(400);
    expect((await post(result, { ...body, deliveryId: "invalid" })).status).toBe(400);
    expect((await post(result, body, { "x-along-channel": "unknown" })).status).toBe(400);
    expect((await post(result, { ...body, channel: "whatsapp" }, { "x-along-channel": "imessage" })).status).toBe(400);
    expect((await post("outbox/0" + id + "/result", body)).status).toBe(400);
    for (const malformed of [{ status: "accepted" }, { status: "accepted", attempt: 1 }, { status: "accepted", deliveryId },
      { ...body, channel: "imessage" }, { ...body, attempt: 2 }, { ...body, deliveryId: "ace840e7-dda3-4f88-a01b-616526b799fc" }]) {
      expect((await post(result, malformed)).status).toBe(409);
    }
    expect((await post(result, body, { "x-along-channel": "telegram" })).status).toBe(409);
    expect(rt.db.prepare("SELECT status FROM outbox").get()).toEqual({ status: "sending" });
    now = new Date(+now + 4 * 60_000);
    await post("outbox/claim", { channel: "whatsapp" });
    expect((await post(result, body)).status).toBe(409);
    expect((await post(result, { ...body, attempt: 2, channel: "whatsapp" })).status).toBe(200);
    expect((await post(result, { ...body, attempt: 2 })).status).toBe(200);
    expect((await post(result, { ...body, attempt: 2, status: "failed" })).status).toBe(409);
    expect(rt.db.prepare("SELECT status FROM outbox").get()).toEqual({ status: "sent" });
  });

  it("prevents a dedicated listener from settling another channel’s claim even if the channel is omitted", async () => {
    const shared = await worker();
    const wa = await worker(undefined, "whatsapp");
    const { id, deliveryId } = enqueue(shared.rt, "imessage");
    const ios = await worker(undefined, "imessage");
    expect((await ios.post("outbox/claim", {})).status).toBe(403);
    expect((await shared.post("outbox/claim", {})).data.messages).toEqual([]);
    await shared.post("outbox/claim", { channel: "imessage" });
    const result = "outbox/" + id + "/result";
    const body = { status: "accepted", attempt: 1, deliveryId };
    expect((await wa.post(result, body)).status).toBe(409);
    expect((await wa.post(result, { ...body, channel: "imessage" })).status).toBe(403);
    expect((await wa.post(result, body, { "x-along-channel": "imessage" })).status).toBe(403);
    expect(shared.rt.db.prepare("SELECT status FROM outbox").get()).toEqual({ status: "sending" });
    expect((await shared.post(result, body)).status).toBe(200);
  });

  it("keeps numeric WhatsApp send receipts stable when an old listener loses the result and upgrades", async () => {
    const { rt, post } = await worker();
    const { id } = enqueue(rt, "whatsapp");
    const old = await post("outbox/claim", {});
    expect(old.data.messages).toMatchObject([{ id, attempt: 1, channel: "whatsapp" }]);
    expect(old.data.messages[0]).not.toHaveProperty("deliveryId");
    now = new Date(+now + 4 * 60_000);
    expect((await post("outbox/claim", {})).data.messages).toEqual([]);
    const upgraded = await post("outbox/claim", { channel: "whatsapp" });
    expect(upgraded.data.messages).toMatchObject([{ id, attempt: 2, channel: "whatsapp" }]);
    expect(upgraded.data.messages[0]).not.toHaveProperty("deliveryId");
    const result = "outbox/" + id + "/result";
    expect((await post(result, { status: "accepted" })).status).toBe(409);
    expect((await post(result, { status: "accepted", attempt: 2 })).status).toBe(200);
  });

  it("never gives an old client a claim previously attempted with a UUID", async () => {
    const { rt, post } = await worker();
    const { id, deliveryId } = enqueue(rt, "whatsapp");
    await post("outbox/claim", { channel: "whatsapp" });
    now = new Date(+now + 4 * 60_000);
    expect((await post("outbox/claim", {})).data.messages).toEqual([]);
    const reissued = await post("outbox/claim", { channel: "whatsapp" });
    expect(reissued.data.messages).toMatchObject([{ id, deliveryId, attempt: 2 }]);
  });

  it("accepts an old WhatsApp report only on a first legacy claim, then requires the current attempt", async () => {
    const { rt, post } = await worker();
    const { id } = enqueue(rt, "whatsapp");
    rt.db.prepare("UPDATE outbox SET delivery_id = NULL WHERE id = ?").run(id);
    const result = "outbox/" + id + "/result";
    expect((await post("outbox/claim", {})).data.messages[0]).toMatchObject({ id, attempt: 1 });
    expect((await post(result, { status: "retry" })).status).toBe(200);
    now = new Date(+now + 61_000);
    expect((await post("outbox/claim", {})).data.messages).toEqual([]);
    expect((await post("outbox/claim", { channel: "whatsapp" })).data.messages[0]).toMatchObject({ id, attempt: 2 });
    expect((await post(result, { status: "accepted" })).status).toBe(409);
    expect(rt.db.prepare("SELECT status FROM outbox").get()).toEqual({ status: "sending" });
    expect((await post(result, { status: "accepted", attempt: 2 })).status).toBe(200);
  });
});

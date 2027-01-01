import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { RequestStore } from "../src/channels/requests";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import type { Act } from "../src/understanding/types";
import { FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

let rt: TestRuntime;
const MAYA = "+14155550902", ALEX = "+14155550901", token = "test-channel-key";
const servers: ReturnType<ReturnType<typeof createApp>["listen"]>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  rt?.db.close();
});
async function setup(mode: "instant" | "pending" = "instant") {
  let now = FIXED_NOW;
  const act = (intent: Act["intent"], text: string, person: string): Act => ({
    intent, text, person, task: "", answer: text === "yes" ? "yes" : "none", change: "none", due: "",
  });
  rt = testRuntime(new MockLLMClient([]), {
    config: { imessage: {
      ...config.imessage, apiKey: token, relay: mode, contactsOnly: true,
      contacts: ALEX + "=crunch-manager," + MAYA + "=crunch-employee",
    } },
    clock: () => now,
    interpreter: { interpret: async ({ text }) => ({ topic: "chat", acts:
      text === "yes" ? [act("answer_request", "yes", "Maya")] :
      text.includes("friday") ? [act("ask_person", text, "the manager")] :
      [act("pass_message", "bring milk", "Maya")] }) },
  });
  const server = createApp(rt).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((done) => server.once("listening", done));
  const post = async (path: string, body: object) => {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/channels/imessage/" + path;
    const res = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const send = async (text: string, id: string, phone = ALEX, channel = "whatsapp") => post("inbound", {
    messageId: id, conversationId: channel + ":" + phone, channel, sender: phone, text, chatType: "dm",
  });
  const claim = async (channel = "whatsapp") => (await post("outbox/claim", { channel })).data.messages;
  const report = async (item: { id: number; attempt: number; deliveryId: string }, status: string) =>
    post("outbox/" + item.id + "/result", { status, attempt: item.attempt, deliveryId: item.deliveryId });
  return { post, send, claim, report, later: (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); } };
}

describe("Messaging boundary, no provider connected", () => {
  it("keeps every open request and the last 40 answers across both directions, in ID order", () => {
    rt = testRuntime(new MockLLMClient([]));
    let now = FIXED_NOW;
    const store = new RequestStore(rt.db, () => now);
    const ask = (from: string, to: string, text: string, company = "work") => store.open(company, {
      fromEmployeeId: from, fromName: from, toEmployeeId: to, toName: to, kind: "question", text, dates: [],
    }).request.id;
    const open = [ask("a", "b", "sent"), ask("b", "a", "received"), ask("a", "a", "self")];
    const old = ask("a", "b", "old");
    store.markSeen("work", [old]);
    store.answer("work", old, "b", "yes", "yes");
    now = new Date(now.getTime() + 30 * 86400_000);
    expect(store.forPerson("work", "a").map(r => r.id)).toEqual(open);
    const answered = Array.from({ length: 46 }, (_, i) => {
      const to = i % 2 ? "a" : "b";
      const id = ask(i % 2 ? "b" : "a", to, String(i));
      store.markSeen("work", [id]);
      store.answer("work", id, to, "yes", "yes");
      return id;
    });
    ask("b", "c", "unrelated");
    ask("b", "a", "other team", "elsewhere");
    expect(store.forPerson("work", "a").map(r => r.id)).toEqual([...open, ...answered.slice(-40)]);
  });

  it("routes a direct relay through the outbox only, then records it once following acceptance", async () => {
    const { send, claim, report } = await setup();
    const results = await Promise.all(Array.from({ length: 6 }, () => send("tell Maya bring milk", "one")));
    for (const { status, data } of results) {
      expect(status).toBe(200);
      expect(data.outbound ?? []).toHaveLength(0);
      expect(data.reply).not.toMatch(/^Sent /);
    }
    const inbox = () => rt.memory!.transcript.list("crunch-tutor", "whatsapp:" + MAYA);
    expect(inbox()).toHaveLength(0);
    expect(await claim("imessage")).toEqual([]);
    const [item, ...more] = await claim();
    expect(more).toEqual([]);
    expect(item).toMatchObject({ toPhone: MAYA, channel: "whatsapp", text: 'Alex says: "bring milk"', attempt: 1 });
    expect(item.deliveryId).toHaveLength(36);
    expect(await claim()).toEqual([]);
    await Promise.all([report(item, "accepted"), report(item, "accepted")]);
    expect(inbox().map((m) => m.text)).toEqual([item.text]);
    expect((await send("tell Maya bring coffee", "one")).status).toBe(409);
    expect(await claim()).toEqual([]);
  });

  it("rejects stale leases after a worker restart and scopes the worker to its own channel", async () => {
    const { send, claim, report, later, post } = await setup();
    await send("remind me in 2 minutes to check the front desk", "two");
    await send("remind me in 2 minutes to lock the back door", "two", ALEX, "imessage");
    later(3);
    expect((await post("outbox/claim", { channel: "other" })).status).toBe(400);
    const wa = await claim();
    expect(wa).toMatchObject([{ toPhone: ALEX, text: expect.stringContaining("front desk"), attempt: 1 }]);
    expect(await claim("imessage")).toMatchObject([{ text: expect.stringContaining("back door") }]);
    later(4);
    const [newer] = await claim();
    expect(newer.attempt).toBe(2);
    expect(newer.deliveryId).toBe(wa[0].deliveryId);
    await report(wa[0], "failed");
    await report({ ...newer, deliveryId: "7fc48af4-aec3-469a-b02c-8e33a71f5265" }, "retry");
    expect(rt.db.prepare("SELECT status FROM outbox WHERE id = ?").get(newer.id)).toEqual({ status: "sending" });
    await report(newer, "accepted");
    expect(rt.db.prepare("SELECT status FROM outbox WHERE id = ?").get(newer.id)).toEqual({ status: "sent" });
  });

  it("does not show a question until accepted and notifies the requester after a definite failure", async () => {
    const { send, claim, report } = await setup();
    await send("can i take friday off", "q", MAYA);
    const question = () => rt.db.prepare("SELECT seen_at, answered_at FROM person_requests").get();
    expect(question()).toMatchObject({ seen_at: null, answered_at: null });
    const [item] = await claim();
    expect(item.toPhone).toBe(ALEX);
    await report(item, "failed");
    expect(rt.memory!.transcript.list("crunch-tutor", "whatsapp:" + ALEX)).toHaveLength(0);
    const failures = await claim();
    expect(failures).toMatchObject([{ toPhone: MAYA, text: expect.stringMatching(/couldn't send/i) }]);
    await report(failures[0], "failed");
    expect(await claim()).toEqual([]);
    // It can be explicitly asked again after a confirmed delivery failure.
    await send("can i take friday off", "q2", MAYA);
    const [second] = await claim();
    expect(second.toPhone).toBe(ALEX);
    await report(second, "accepted");
    expect(question()).toMatchObject({ seen_at: expect.any(String) });
    await send("yes", "a1", ALEX);
    expect(await claim()).toMatchObject([{ toPhone: MAYA, text: expect.stringMatching(/said yes/) }]);
    expect(rt.db.prepare("SELECT count(*) AS n FROM approved_time_off").get()).toEqual({ n: 1 });
  });

  it("stores both directives in a single text when the target and provider ID match", async () => {
    const { send, later, claim } = await setup();
    const msg = "remind me in 1 minute to order milk and remind me in 3 minutes to lock up";
    const response = await send(msg, "twice");
    expect(response.data.reply).toMatch(/order milk.*lock up/s);
    await send(msg, "twice");
    later(1);
    expect(await claim()).toMatchObject([{ text: "Reminder: order milk" }]);
    later(2);
    expect(await claim()).toMatchObject([{ text: "Reminder: lock up" }]);
  });

  it("on reply-only iMessage, explicitly sets expectations and delivers due reminders on next contact", async () => {
    const { send, claim, later } = await setup("pending");
    const text = (s: string, id: string, phone = ALEX) => send(s, id, phone, "imessage");
    const outcome = await text("remind me in 2 minutes to order milk", "a");
    expect(outcome.data.reply).toMatch(/next (?:time|text|message)/i);
    expect((await text("hello", "b")).data.reply).not.toContain("order milk");
    later(3);
    expect(await claim("imessage")).toEqual([]);
    expect((await text("hello", "c", MAYA)).data.reply).not.toContain("order milk");
    const [first, replay] = await Promise.all([text("hello", "d"), text("hello", "d")]);
    expect(first.data.reply).toContain("Reminder: order milk");
    expect(first.data.reply).toBe(replay.data.reply);
    expect((await text("hello", "e")).data.reply).not.toContain("order milk");
  });
});

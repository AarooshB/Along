import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { GroupStore } from "../src/channels/groups";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

describe("Staff-only Telegram connector behind the listener", () => {
  let rt: TestRuntime, now: Date, base: string;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;
  const headers = { "Content-Type": "application/json", authorization: "Bearer fake" };
  const post = async (path: string, body: object) => fetch(base + "/channels/imessage/" + path, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const send = async (text: string, id: string, chatType = "dm", sender = "tg:7744") => post("inbound", {
    sender, channel: "telegram", conversationId: chatType === "dm" ? "telegram:123:7744" : "telegram:123:-900:topic:91",
    chatType, messageId: id, text,
  });
  const claims = async () => (await (await post("outbox/claim", { channel: "telegram" })).json()).messages;
  beforeEach(async () => {
    now = FIXED_NOW;
    rt = testRuntime(new MockLLMClient([]), {
      config: { staffChannel: "telegram", imessage: {
        ...config.imessage, contactsOnly: true, relay: "instant", apiKey: "fake",
        contacts: "tg:7744=crunch-manager,tg:7799=crunch-employee",
      } },
      clock: () => now,
    });
    server = createApp(rt).listen(0, "127.0.0.1");
    await new Promise((done) => server!.once("listening", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server failed");
    base = "http://127.0.0.1:" + address.port + "/api";
  });
  afterEach(async () => {
    if (server) await new Promise<void>((done) => server!.close(() => done()));
    rt?.db.close();
  });

  it("sends proactive reminders to a person and only to the topic that requested the group reminder", async () => {
    expect((await (await send("remind Maya in 2 minutes to sign in", "1")).json()).reply).toMatch(/Maya/);
    expect((await (await send("@Along remind us in 2 minutes to open", "2", "group")).json()).reply).toMatch(/group/);
    expect(await claims()).toEqual([]);
    now = new Date(now.getTime() + 121_000);
    const messages = await claims();
    expect(messages).toMatchObject([
      { channel: "telegram", toTelegramUserId: "7799", text: "Reminder from Alex: sign in" },
      { channel: "telegram", toConversation: "telegram:123:-900:topic:91", text: "Reminder from Alex: open" },
    ]);
    expect(messages.some((m: object) => "toPhone" in m)).toBe(false);
    for (const { id, attempt, deliveryId } of messages) {
      expect((await post("outbox/" + id + "/result", { status: "paused", attempt, deliveryId })).status).toBe(400);
      expect((await post("outbox/" + id + "/result", { status: "accepted", attempt, deliveryId })).status).toBe(200);
    }
    expect(await claims()).toHaveLength(0);
    expect(rt.memory!.transcript.list("crunch-tutor", "telegram:123:-900:topic:91").at(-1)?.text).toBe(messages[1].text);
  });

  it("keeps the original company after a bot rejoins, without resurfacing earlier group reminders", async () => {
    await send("@Along remind us in 5 minutes to order cups", "1", "group");
    const conversationId = "telegram:123:-900:membership:41:topic:91";
    const store = new GroupStore(rt.db);
    expect(store.admit("elsewhere", { channel: "telegram", conversationId })).toBe(false);
    expect(store.admit("elsewhere", { channel: "telegram", conversationId: "telegram:123:-900:membership:41" })).toBe(false);
    const response = await post("inbound", { sender: "tg:7744", channel: "telegram", chatType: "group",
      conversationId, messageId: "2", text: "Along, show my reminders" });
    expect((await response.json()).reply).toMatch(/No reminders are scheduled for this group/);
  });

  it("checks DM readiness before promising a private reminder or either side of a coverage request", async () => {
    const telegram = async (messageId: string, text: string, telegramReady: string[], group = true) =>
      (await post("inbound", { messageId, sender: "tg:7744", text, telegramReady, channel: "telegram",
        chatType: group ? "group" : "dm", conversationId: group ? "telegram:123:-900" : "telegram:123:7744" })).json();
    expect((await telegram("1", "remind Maya in 2 minutes to close", ["7744"], false)).reply).toMatch(/\/start/);
    expect((await telegram("2", "@Along remind me in 2 minutes to close", [])).reply).toMatch(/\/start/);
    const ask = "@Along ask Maya if she can cover my shift Friday";
    expect((await telegram("3", ask, ["7799"])).reply).toMatch(/DM me \/start first/);
    expect((await telegram("4", ask, ["7744"])).reply).toMatch(/\/start/);
    // The same message ID cannot become a send after someone opts in.
    expect((await telegram("4", ask, ["7744", "7799"])).reply).toMatch(/\/start/);
    expect(await claims()).toEqual([]);
    expect((await telegram("5", ask, ["7744", "7799"])).reply).toMatch(/privately/);
    expect((await telegram("6", "@Along remind us in 2 minutes to restock", [])).reply).toMatch(/this group/);
    now = new Date(now.getTime() + 121_000);
    expect(await claims()).toMatchObject([{ toTelegramUserId: "7799" }, { toConversation: "telegram:123:-900" }]);
  });

  it("blocks playground impersonation and refuses unrelated provider traffic when launched for staff", async () => {
    expect((await fetch(base + "/users", { headers })).status).toBe(404);
    expect((await fetch(base + "/playground/imessage", { method: "POST", headers, body: "{}" })).status).toBe(404);
    expect((await post("outbox/claim", { channel: "whatsapp" })).status).toBe(403);
    expect((await post("inbound", { sender: "tg:7744", conversationId: "x", text: "hello", messageId: "a" })).status).toBe(403);
    for (const sender of ["tg:9001", "+13105550401", "Alex", "7744"]) {
      const answer = await (await send("what's our pricing?", "22", "group", sender)).json();
      expect(answer.reply).toBeNull();
    }
    expect((await (await send("what's our pricing?", "22", "group")).json()).reply).toContain("$");
  });

  it("rechecks the approval role before releasing a queued booking review", async () => {
    const result = await post("inbound", { channel: "telegram", sender: "tg:7799", conversationId: "telegram:123:7799",
      messageId: "1", text: "book Guest for a tune-up tomorrow at 10am for 45 minutes",
      telegramReady: ["7744", "7799"], chatType: "dm" });
    expect((await result.json()).reply).toMatch(/notice for a manager/);
    rt.db.prepare("UPDATE users SET role = 'employee' WHERE user_id = ?").run("crunch-manager");
    expect(await claims()).toEqual([]);
    expect(rt.db.prepare("SELECT status FROM outbox WHERE kind = 'manager_review'").get()).toEqual({ status: "failed" });
    expect(await claims()).toMatchObject([{ toTelegramUserId: "7799", text: expect.stringMatching(/couldn't send/) }]);
  });

  it("delivers private booking status changes once, never the customer, service, date or confirmation code", async () => {
    const command = "book Nina Patel for a haircut tomorrow at 3pm for 45 minutes";
    const booking = async (text: string, messageId: string, sender = "7744", telegramReady = ["7744", "7799"]) =>
      (await post("inbound", { channel: "telegram", sender: "tg:" + sender, conversationId: "telegram:123:" + sender,
        messageId, text, telegramReady, chatType: "dm" })).json();
    const notice = async (to: string, match: RegExp) => {
      const all = await claims();
      expect(all).toMatchObject([{ toTelegramUserId: to, text: expect.stringMatching(match) }]);
      const [{ id, attempt, deliveryId, text }] = all;
      expect(text).not.toMatch(/Nina|Patel|haircut|CHANGE|15:00|2026/);
      expect((await post("outbox/" + id + "/result", { status: "accepted", attempt, deliveryId })).status).toBe(200);
    };
    expect((await booking(command, "1", "7799")).reply).toMatch(/pending.*notice for a manager/);
    expect((await booking(command, "1", "7799")).reply).toMatch(/pending/);
    expect((await booking(command, "2", "7799")).reply).toMatch(/already pending/);
    await notice("7744", /request #1 needs review/);
    await booking("confirm booking #1", "3");
    await booking("confirm booking #1", "4");
    await notice("7799", /#1 was confirmed/);
    for (const [step, action, past] of [["5", "move booking #1 to Friday at 4pm", "moved"], ["6", "cancel booking #1", "cancelled"]]) {
      const preview = await booking(action, step);
      expect(await claims()).toHaveLength(0);
      const confirm = preview.reply.match(/CONFIRM CHANGE [0-9A-F]{8}/)[0];
      await booking(confirm, step + "a");
      await booking(confirm, step + "b");
      await notice("7799", new RegExp("#1 was " + past));
    }
    expect((await booking(command, "7", "7799", ["7799"])).reply).toMatch(/pending.*couldn't notify/);
    expect(await claims()).toHaveLength(0);
    expect((await booking("pending bookings", "8")).reply).toContain("Nina");
    expect(JSON.stringify(rt.db.prepare("SELECT text FROM channel_messages").all())).not.toMatch(/Nina|haircut|CHANGE/);
  });
});

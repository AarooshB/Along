/**
 * V: the WhatsApp channel on the harness side. Reminders and other messages go out without being texted first,
 * nobody outside the configured numbers is ever messaged, and groups behave as they do on iMessage.
 * Clock: Wed 2026-11-18, 10:00 in Los Angeles (Crunch Tutor).
 */
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { ImessageInbound } from "../src/channels/imessageGateway";
import { config } from "../src/config";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import { parseReminder } from "../src/reminders/parse";
import type { Act } from "../src/understanding/types";
import { zonedToUtc } from "../src/util/dates";
import { FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

const LA = "America/Los_Angeles";
const ALEX = "+14155550901", MAYA = "+14155550902", JORDAN = "+14155550903";
const GROUP = "whatsapp:120363000000000001@g.us", GROUP_2 = "whatsapp:120363000000000002@g.us";
const KEY = "test-channel-key";
const act = (a: Partial<Act> & Pick<Act, "intent">): Act => ({ person: "", text: "", answer: "none", task: "", change: "none", due: "", ...a });

let rt: TestRuntime, llm: MockLLMClient, now = FIXED_NOW, n = 0;
afterEach(() => { rt?.db.close(); now = FIXED_NOW; });

function start(replies: string[] = [], relay: "instant" | "pending" = "instant") {
  const queue: Act[][] = [];
  llm = new MockLLMClient(replies.map((r) => say(r)));
  rt = testRuntime(llm, {
    clock: () => now,
    interpreter: { interpret: async () => { const acts = queue.shift(); return acts ? { acts, topic: "chat" } : null; } },
    config: {
      scheduleIntake: { useModel: false },
      imessage: { ...config.imessage, apiKey: KEY, relay, contactsOnly: true, contacts: `${ALEX}=crunch-manager, ${MAYA}=crunch-employee, ${JORDAN}=crunch-tutor/ct-t2` },
    } as never,
  });
  return (sender: string, text: string, acts?: Act[], extra: Partial<ImessageInbound> = {}) => {
    queue.length = 0;
    if (acts) queue.push(acts);
    return rt.imessage.handle({ conversationId: `whatsapp:${sender}`, messageId: `v${++n}`, sender, text, chatType: "dm", channel: "whatsapp", ...extra });
  };
}
const inGroup = (conversationId = GROUP) => ({ conversationId, chatType: "group" as const });
const later = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); };

describe("V reading a reminder", () => {
  const read = (text: string) => {
    const r = parseReminder(text, FIXED_NOW, LA);
    return r?.kind === "set" ? `${r.who} | ${r.what} | ${r.date} ${r.time}` : r?.kind;
  };
  it.each([
    ["remind me at 4 to call the supplier", "me | call the supplier | 2026-11-18 16:00"],
    ["can you remind me to call the supplier at 4pm?", "me | call the supplier?| 2026-11-18 16:00".replace("?|", " |")],
    ["remind me in 20 minutes to check the printer", "me | check the printer | 2026-11-18 10:20"],
    ["remind me in 2 mins to stretch", "me | stretch | 2026-11-18 10:02"],
    ["remind me to lock up in half an hour", "me | lock up | 2026-11-18 10:30"],
    ["remind me tomorrow to order ink", "me | order ink | 2026-11-19 09:00"],
    ["remind me to order ink tmrw", "me | order ink | 2026-11-19 09:00"],
    ["remind maya tomorrow at 9am to bring the keys", "maya | bring the keys | 2026-11-19 09:00"],
    ["remind Maya Patel friday at 3:30 about the parent meeting", "Maya Patel | the parent meeting | 2026-11-20 15:30"],
    ["hey along remind jordan to bring the calculators tomorrow at 8", "jordan | bring the calculators | 2026-11-19 08:00"],
    ["remind us friday at noon that the lunch order closes", "us | the lunch order closes | 2026-11-20 12:00"],
    ["remind me tonight to send the grades", "me | send the grades | 2026-11-18 19:00"],
    ["remind me at 9 to open up", "me | open up | 2026-11-18 21:00"],
    ["remind me tomorrow morning to open up", "me | open up | 2026-11-19 09:00"],
    ["remind me at 9am to open up", "me | open up | 2026-11-19 09:00"],
    ["set a reminder for 5pm to clean the whiteboards", "me | clean the whiteboards | 2026-11-18 17:00"],
    ["remind me on dec 3rd at 10am to renew the lease", "me | renew the lease | 2026-12-03 10:00"],
    ["remind me to ask about the friday deposit at 4", "me | ask about the friday deposit | 2026-11-18 16:00"],
    ["remind me at 4 to order 12 pens", "me | order 12 pens | 2026-11-18 16:00"],
  ])("%s", (text, expected) => expect(read(text)).toBe(expected));

  it.each([
    "remind me to call the bank", // no time: a task, as before
    "remind me to submit payroll by friday", // a deadline
    "remind jordan to bring the calculators tomorrow", // tomorrow is when to bring them
    "remind me what time we open tomorrow",
    "did you remind maya at 3",
    "tell maya to come at 4",
    "whats on my list",
  ])("leaves %s alone", (text) => expect(read(text)).toBeUndefined());

  it("clarifies unsupported repetitions and does not set a time that has passed", () => {
    expect(parseReminder("remind me every other monday at 9 to order milk", FIXED_NOW, LA)).toMatchObject({ kind: "problem", reply: expect.stringMatching(/repeat/i) });
    expect(parseReminder("remind me today at 8am to open", FIXED_NOW, LA)).toMatchObject({ kind: "problem", reply: expect.stringMatching(/passed/) });
  });

  it("gets the clock right on both sides of daylight saving", () => {
    expect(zonedToUtc("2026-10-31", "09:00", LA).toISOString()).toBe("2026-10-31T16:00:00.000Z");
    expect(zonedToUtc("2026-11-01", "09:00", LA).toISOString()).toBe("2026-11-01T17:00:00.000Z");
    expect(zonedToUtc("2027-03-14", "09:00", LA).toISOString()).toBe("2027-03-14T16:00:00.000Z");
  });
});

describe("V reminders go out on their own", () => {
  it("sends once, when due, to the right person", async () => {
    const text = start();
    const out = await text(ALEX, "remind maya in 30 minutes to bring the keys");
    expect(out.reply).toMatch(/I'll remind Maya Wed Nov 18 at 10:30am: "bring the keys"/);
    expect(await rt.imessage.outbox()).toEqual([]);
    later(30);
    const [due, ...more] = await rt.imessage.outbox();
    expect(more).toEqual([]);
    expect(due).toMatchObject({ toPhone: MAYA, text: "Reminder from Alex: bring the keys" });
    expect(await rt.imessage.outbox()).toEqual([]);
    await rt.imessage.outboxResult(due.id, "accepted");
    later(60);
    expect(await rt.imessage.outbox()).toEqual([]);
    // It is part of Maya's chat now, so a follow-up makes sense.
    expect(rt.memory!.transcript.list("crunch-tutor", `whatsapp:${MAYA}`).at(-1)).toMatchObject({ senderKind: "assistant", text: "Reminder from Alex: bring the keys", audience: "person:ct-t1" });
  });

  it("'who sent that' is about the reminder that just arrived", async () => {
    const text = start();
    await text(ALEX, "remind maya in 5 minutes to bring the keys");
    later(5);
    const [due] = await rt.imessage.outbox();
    await rt.imessage.outboxResult(due.id, "accepted");
    expect((await text(MAYA, "ok will do. who sent that", [act({ intent: "check_messages" })])).reply).toBe("That was from Alex.");
  });

  it("tries again after a send that certainly failed, and never after one that may have gone out", async () => {
    const text = start();
    await text(ALEX, "remind me in 5 minutes to call the bank");
    later(5);
    const [first] = await rt.imessage.outbox();
    await rt.imessage.outboxResult(first.id, "retry");
    expect(await rt.imessage.outbox()).toEqual([]);
    later(1);
    const [second] = await rt.imessage.outbox();
    expect(second.id).toBe(first.id);
    await rt.imessage.outboxResult(second.id, "uncertain");
    later(600);
    expect(await rt.imessage.outbox()).toEqual([]);
  });

  it("offers a message again when the listener stopped before reporting, and says when it is late", async () => {
    const text = start();
    await text(ALEX, "remind me in 5 minutes to call the bank");
    later(5);
    const [first] = await rt.imessage.outbox();
    later(60);
    const [again] = await rt.imessage.outbox();
    expect(again.id).toBe(first.id);
    expect(again.text).toMatch(/call the bank\n\(This was for Wed Nov 18 at 10:05am\. Sorry it's late\.\)/);
  });

  it("tells the person who set it when it could not be delivered", async () => {
    const text = start();
    await text(ALEX, "remind maya in 5 minutes to bring the keys");
    later(5);
    const [due] = await rt.imessage.outbox();
    await rt.imessage.outboxResult(due.id, "failed");
    expect(await rt.imessage.outbox()).toMatchObject([{ toPhone: ALEX, text: 'I couldn\'t send your reminder to Maya: "bring the keys"' }]);
  });

  it("a redelivered text sets one reminder", async () => {
    const text = start();
    for (let i = 0; i < 2; i++) await text(ALEX, "remind me in 5 minutes to call", undefined, { messageId: "same" });
    later(5);
    expect(await rt.imessage.outbox()).toHaveLength(1);
  });

  it("does the other half of the text too", async () => {
    const text = start();
    const out = await text(ALEX, "remind me at 4 to call the bank. also tell maya im running late", [act({ intent: "pass_message", person: "Maya", text: "im running late" })]);
    expect(out.reply).toMatch(/I'll remind you Wed Nov 18 at 4pm: "call the bank"[\s\S]*Sent to Maya/);
    expect(out.outbound).toEqual([{ toPhone: MAYA, text: 'Alex says: "im running late"' }]);
  });

  it("lists and cancels your own, and only a lead or manager can cancel someone else's", async () => {
    const text = start();
    await text(ALEX, "remind me at 4 to call the bank");
    await text(ALEX, "remind me at 5 to lock up");
    expect((await text(ALEX, "what are my reminders")).reply).toMatch(/^Coming up:\n1\. .*4pm: call the bank\n2\. .*5pm: lock up$/);
    expect((await text(MAYA, "cancel reminder 1")).reply).toMatch(/don't see a reminder 1/);
    expect((await text(ALEX, "cancel the bank reminder")).reply).toMatch(/^Cancelled: 1\./);
    await text(MAYA, "remind me at 6 to eat");
    expect((await text(ALEX, "cancel reminder 3")).reply).toMatch(/^Cancelled: 3\./);
    later(24 * 60);
    expect((await rt.imessage.outbox()).map((m) => m.text)).toEqual([expect.stringContaining("lock up")]);
  });

  it("reminding the whole team from a private chat needs a lead or manager", async () => {
    const text = start();
    expect((await text(MAYA, "remind everyone at 4 to clean up")).reply).toMatch(/Only a lead or manager/);
    const out = await text(ALEX, "remind everyone at 4 to clean up");
    expect(out.reply).toMatch(/I don't have a number for Jamie/);
    later(6 * 60);
    expect((await rt.imessage.outbox()).map((m) => m.toPhone).sort()).toEqual([ALEX, MAYA, JORDAN]);
  });

  it("on iMessage without proactive sending, nothing changes", async () => {
    const text = start([], "pending");
    const out = await text(ALEX, "remind me at 4 to call the bank", [act({ intent: "create_task", person: "me", task: "call the bank", due: "at 4" })]);
    expect(out.reply).toMatch(/Added/);
    later(24 * 60);
    expect(await rt.imessage.outbox()).toEqual([]);
  });
});

describe("V who can be messaged", () => {
  it("a message to someone arrives right away, and their yes finds its question", async () => {
    const text = start();
    const asked = await text(MAYA, "can i get friday off", [act({ intent: "ask_person", person: "the manager", text: "can i get friday off" })]);
    expect(asked.outbound).toMatchObject([{ toPhone: ALEX, text: expect.stringMatching(/^Maya asks: "can i get friday off/) }]);
    const yes = await text(ALEX, "yes", [act({ intent: "answer_request", person: "Maya Patel", text: "yes", answer: "yes" })]);
    expect(yes.outbound).toMatchObject([{ toPhone: MAYA, text: expect.stringMatching(/^Alex said yes/) }]);
    expect(yes.reply).toMatch(/marked off/);
  });

  it("the made-up numbers in the demo data are never used", async () => {
    const text = start();
    const all = await text(ALEX, "tell everyone staff meeting monday 4pm", [act({ intent: "pass_message", person: "everyone", text: "staff meeting monday 4pm" })]);
    expect(all.outbound!.map((o) => o.toPhone).sort()).toEqual([MAYA, JORDAN]);
    expect(await rt.imessage.handle({ conversationId: "x", messageId: "seed", sender: "+13105550401", text: "hi", channel: "whatsapp" })).toMatchObject({ route: "unknown_sender" });
  });

  it("staff still can't message the whole team", async () => {
    const text = start();
    const out = await text(MAYA, "tell everyone im the boss now", [act({ intent: "pass_message", person: "everyone", text: "im the boss now" })]);
    expect(out.reply).toMatch(/Only a lead or manager/);
    expect(out.outbound ?? []).toEqual([]);
  });
});

describe("V group chats", () => {
  it("stays quiet unless addressed, and answers when it is", async () => {
    const text = start(["We open at 3pm."]);
    expect((await text(MAYA, "lol see you all later", undefined, inGroup())).reply).toBeNull();
    expect((await text(MAYA, "Along, when do we open", undefined, inGroup())).reply).toMatch(/3pm/);
  });

  it("knows who is speaking in each group and keeps two groups apart", async () => {
    const text = start(["one", "two", "three"]);
    const a = await text(MAYA, "Along, first question", undefined, inGroup());
    const b = await text(ALEX, "Along, second question", undefined, inGroup());
    await text(MAYA, "Along, third question", undefined, inGroup(GROUP_2));
    expect([a, b].map((o) => o.sender.known && o.sender.actor.userId)).toEqual(["crunch-employee", "crunch-manager"]);
    const said = (id: string) => rt.memory!.transcript.list("crunch-tutor", id).filter((m) => m.senderKind === "person").map((m) => `${m.senderName}: ${m.text}`);
    expect(said(GROUP)).toEqual(["Maya Patel: Along, first question", "Alex Morgan: Along, second question"]);
    expect(said(GROUP_2)).toEqual(["Maya Patel: Along, third question"]);
    // Team chats feed the company memory (system prompt), but the history itself is per chat.
    expect(JSON.stringify(llm.requests.at(-1)!.messages.slice(1))).not.toMatch(/first question|second question/);
  });

  it("'remind us' posts back into that group, 'remind me' goes to the person", async () => {
    const text = start();
    await text(MAYA, "Along, remind us in 10 minutes to take a photo", undefined, inGroup());
    await text(MAYA, "Along, remind me in 10 minutes to charge my phone", undefined, inGroup());
    later(10);
    expect(await rt.imessage.outbox()).toMatchObject([
      { toConversation: GROUP, text: "Reminder from Maya: take a photo" }, { toPhone: MAYA, text: "Reminder: charge my phone" },
    ]);
  });
});

describe("V outbox routes", () => {
  it("need the channel key and report results", async () => {
    const text = start();
    await text(ALEX, "remind me in 1 minute to call");
    later(1);
    const server = createApp(rt).listen(0, "127.0.0.1");
    const post = async (path: string, body: object = {}, key?: string) => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/channels/imessage/outbox/${path}`, {
        method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() as { messages: { id: number }[] } };
    };
    try {
      await new Promise((r) => server.once("listening", r));
      expect((await post("claim")).status).toBe(401);
      const ok = await post("claim", {}, KEY);
      expect(ok.body.messages).toMatchObject([{ toPhone: ALEX, text: "Reminder: call" }]);
      const path = `${ok.body.messages[0].id}/result`;
      expect((await post(path, { status: "accepted" })).status).toBe(401);
      expect((await post(path, { status: "nonsense" }, KEY)).status).toBe(400);
      expect((await post(path, { status: "accepted" }, KEY)).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

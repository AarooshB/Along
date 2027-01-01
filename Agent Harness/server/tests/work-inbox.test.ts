import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestStore } from "../src/channels/requests";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { FIXED_NOW, svcCtx, testRuntime, type TestRuntime, USERS } from "./helpers";

const alex = "+13105550401", maya = "+13105550403", jordan = "+13105550404";
let rt: TestRuntime;
afterEach(() => { rt?.db.close(); });

function setup(relay: "instant" | "pending" = "instant") {
  let now = FIXED_NOW, seq = 0;
  const llm = new MockLLMClient([]);
  rt = testRuntime(llm, { clock: () => now, config: { imessage: { ...config.imessage, relay } } });
  const send = (text: string, sender = maya, opts: { group?: boolean; id?: string } = {}) => rt.imessage.handle({
    text, sender, conversationId: opts.group ? "room" : "dm-" + sender,
    messageId: opts.id ?? String(++seq), chatType: opts.group ? "group" : "dm",
  }, { queueRelays: true });
  return {
    llm, send, at: (iso: string) => { now = new Date(iso); },
    due: () => rt.imessage.outbox("imessage"),
    waiting: () => rt.db.prepare("SELECT * FROM outbox WHERE status = 'scheduled' ORDER BY id").all(),
    requests: new RequestStore(rt.db, () => now),
  };
}

const fromAlex = {
  fromEmployeeId: "ct-owner", fromName: "Alex", toEmployeeId: "ct-t1", toName: "Maya",
  dates: [], kind: "question" as const, text: "Sensitive locker instructions",
};
const booking = (name: string, time = "3pm") => `book ${name} for a tune-up tomorrow at ${time} for 45m`;

describe("Private operations inbox", () => {
  it("shows staff and managers actionable IDs with role and participant scope, then opens items on explicit lookup", async () => {
    const { send, requests, waiting, llm } = setup();
    const ctx = await svcCtx(rt, USERS.crunchManager);
    const { ticket } = await rt.services.tickets.createTicket(ctx, {
      title: "Confidential customer name", description: "Private internal note", assignee: "Maya", assigneeEmployeeId: "ct-t1",
      dueDate: "2026-11-18", dueTime: "09:30",
    });
    const { request: incoming } = requests.open("crunch-tutor", fromAlex);
    requests.markSeen("crunch-tutor", [incoming.id]);
    const { request: outgoing } = requests.open("crunch-tutor", {
      ...fromAlex, fromEmployeeId: "ct-t1", fromName: "Maya", toEmployeeId: "ct-t2", toName: "Jordan", text: "Sensitive waiting note",
    });
    await send(booking("Sensitive Client One"));
    await send(booking("Sensitive Client Two", "5pm"), jordan);
    const before = waiting();

    const staff = await send("Can you summarize my work inbox?");
    expect(staff.route).toBe("briefing");
    expect(staff.reply).toMatch(/Your open tasks[\s\S]*My task #1 · Overdue at 9:30am/);
    expect(staff.reply).toMatch(/Questions to answer[\s\S]*Question #1[\s\S]*Question #2 · waiting for delivery/);
    expect(staff.reply).toMatch(/Your booking requests awaiting review[\s\S]*Booking #1 · Thu Nov 19 at 3pm/);
    expect(staff.reply).not.toMatch(/Booking #2|Confidential|Private internal note|Sensitive|tune-up/i);

    const manager = await send("my inbox", alex);
    expect(manager.reply).toMatch(/Booking requests to review[\s\S]*Booking #1[\s\S]*Booking #2/);
    expect(manager.reply).not.toMatch(/My task|locker|Sensitive|Private internal note|tune-up/);
    expect((await send(`my task #${ticket.id}`)).reply).toContain("Confidential customer name");
    expect((await send(`my task #${ticket.id}`, jordan)).reply).not.toContain("Confidential");
    expect((await send(`question #${incoming.id}`)).reply).toContain("Sensitive locker instructions");
    expect((await send(`question #${outgoing.id}`, jordan)).reply).not.toContain("Sensitive waiting note");
    expect((await send(`question #${outgoing.id}`, alex)).reply).not.toContain("Sensitive waiting note");
    expect((await send("booking #1")).reply).toContain("Sensitive Client One");
    expect((await send("@Along my work inbox", maya, { group: true })).reply).toMatch(/DM me/);
    expect((await send(`@Along question #${incoming.id}`, maya, { group: true })).reply).toMatch(/DM me/);
    expect(waiting()).toEqual(before);
    expect(llm.callCount).toBe(0);
    expect(rt.memory!.transcript.list("crunch-tutor", "dm-" + maya)).toEqual([]);
  });

  it("is opt-in per person, rerenders from the latest records, and stops without messaging anyone else", async () => {
    const { send, requests, waiting, at, due, llm } = setup();
    const ctx = await svcCtx(rt, USERS.crunchManager);
    expect((await send("my inbox")).reply).toMatch(/Nothing open/);
    expect((await send("Can you summarize my inbox?", alex)).reply).toMatch(/my work inbox.*email/i);
    expect((await send("@Along my inbox every weekday at 9am", maya, { group: true })).reply).toMatch(/DM me/);
    expect((await send('"my inbox every weekday at 9am"')).reply).toMatch(/didn't schedule/);
    expect(waiting()).toEqual([]);

    const schedule = "my inbox every weekday at 9am";
    const consent = await send(schedule, maya, { id: "opt-in" });
    expect(consent.reply).toMatch(/private check.*9am.*Reminder 1/i);
    expect((await send(schedule, maya, { id: "opt-in" })).reply).toEqual(consent.reply);
    expect((await send("check my work inbox every weekday at 9am")).reply).toMatch(/already scheduled/);
    expect(waiting()).toHaveLength(1);
    const { ticket } = await rt.services.tickets.createTicket(ctx, {
      title: "Do not reveal old title", assignee: "Maya", assigneeEmployeeId: "ct-t1",
    });
    await rt.services.tickets.updateTicket(ctx, { ticketId: ticket.id, status: "done" });
    const { ticket: current } = await rt.services.tickets.createTicket(ctx, {
      title: "Do not reveal new title", assignee: "Maya", assigneeEmployeeId: "ct-t1", dueDate: "2026-11-19", dueTime: "14:30",
    });
    const { request } = requests.open("crunch-tutor", fromAlex);
    requests.markSeen("crunch-tutor", [request.id]);
    await send(booking("Private Customer"));
    await send("confirm booking #1", alex);
    at("2026-11-19T17:00:00Z");
    const items = await due();
    const [notice, check] = items;
    expect(items).toHaveLength(2);
    expect(notice.text).toContain("Your booking #1 was confirmed");
    expect(check).toMatchObject({ toPhone: maya });
    expect(check.text).toMatch(/My task #2 · Due today at 2:30pm[\s\S]*Question #1[\s\S]*Your confirmed bookings today and tomorrow[\s\S]*Booking #1/);
    expect(check.text).not.toMatch(/task #1|Private Customer|tune-up|Do not reveal|Sensitive locker/);
    for (const item of items) await rt.imessage.outboxResult(item.id, "accepted", item);
    await rt.services.tickets.updateTicket(ctx, { ticketId: current.id, status: "done" });
    rt.registry.unregister("message_person");
    at("2026-11-20T17:00:00Z");
    const [second] = await due();
    expect(second.text).toMatch(/Nothing open/);
    await rt.imessage.outboxResult(second.id, "accepted", second);
    expect(JSON.stringify(waiting())).not.toMatch(/Private Customer|Do not reveal|Sensitive locker/);
    expect((await send("cancel reminder 1")).reply).toMatch(/Cancelled/);
    expect(waiting()).toEqual([]);
    expect(llm.callCount).toBe(0);
  });

  it("uses fresh manager permissions at delivery and supports reply-only private checks", async () => {
    const { send, at, due, llm } = setup("pending");
    await send(booking("Another Private Customer"));
    expect((await send("send me a daily work inbox at 9am", alex)).reply).toMatch(/next private message/);
    rt.db.prepare("UPDATE users SET role = 'employee' WHERE user_id = ?").run(USERS.crunchManager);
    at("2026-11-19T17:00:00Z");
    expect(await due()).toEqual([]);
    const reply = (await send("my inbox", alex, { id: "due" })).reply!;
    expect(reply.match(/Your work inbox/g)).toHaveLength(1);
    expect(reply).not.toMatch(/Booking|Private Customer/);
    expect((await send("my inbox", maya)).reply).toContain("Booking #1");
    expect((await send("my inbox", alex, { id: "due" })).reply).toBe(reply);
    expect(rt.memory!.transcript.list("crunch-tutor", "dm-" + alex)).toEqual([]);
    expect(llm.callCount).toBe(0);
  });

  it("sets, finds, changes and cancels the selected morning briefing without touching tasks", async () => {
    const { send, waiting, at, due, llm } = setup();
    await rt.services.tickets.createTicket(await svcCtx(rt, USERS.crunchManager), {
      title: "Leave this task alone", assignee: "Maya", assigneeEmployeeId: "ct-t1",
    });
    const taskRows = () => rt.db.prepare("SELECT * FROM tickets ORDER BY id").all();
    const before = taskRows();
    expect((await send("I want a short morning briefing every weekday at 8am")).reply).toMatch(/private check.*8am.*Reminder 1/i);
    expect((await send("What reminders do I have?")).reply).toMatch(/Coming up:[\s\S]*1\..*8am.*every weekday/);
    expect((await send("Change that to 8:30am")).reply).toMatch(/Updated reminder 1\..*8:30am.*every weekday/);
    expect((await send("Cancel it")).reply).toMatch(/Cancelled: 1\..*8:30am/);
    expect((await send("What reminders do I have?")).reply).toBe("You have no reminders scheduled.");
    expect((await send("I want a short morning briefing every other Wednesday at 8am")).reply).toMatch(/specify one schedule/);
    expect((await send("I want a morning briefing every weekday at 8am. Actually don't.")).reply).toMatch(/specify one schedule/);
    at("2026-11-19T16:30Z");
    expect(await due()).toEqual([]);
    expect(waiting()).toEqual([]);
    expect(taskRows()).toEqual(before);
    expect(llm.callCount).toBe(0);
  });

  it.each([
    "Could I get a quick weekday briefing at 8am?",
    "I'd like morning briefings each workday at 8am",
    "Every weekday at 8am, send me a short morning briefing",
  ])("recognizes a work briefing request: %s", async request => {
    const { send, waiting, llm } = setup();
    expect((await send(request)).reply).toMatch(/private check.*every weekday at 8am/i);
    expect(waiting()).toHaveLength(1);
    expect(llm.callCount).toBe(0);
  });
});

describe("Current booking review notices", () => {
  it.each(["instant", "pending"] as const)("drops a resolved manager review but keeps the requester update in %s mode", async relay => {
    const { send, due } = setup(relay);
    expect((await send(booking("Private Client"))).reply).toMatch(/queued a private notice for a manager/);
    const decided = await send("confirm booking #1", alex);
    expect(decided.reply).toMatch(/#1 · confirmed/);
    expect(decided.reply).not.toMatch(/needs review/);
    if (relay === "instant") {
      expect(await due()).toMatchObject([{ toPhone: maya, text: expect.stringMatching(/Your booking #1 was confirmed/) }]);
      expect(rt.db.prepare("SELECT status FROM outbox WHERE kind = 'manager_review'").get()).toEqual({ status: "cancelled" });
    } else {
      expect((await send("next messages", maya)).reply).toMatch(/Your booking #1 was confirmed/);
      expect((await send("next messages", alex)).reply).not.toMatch(/needs review/);
    }
  });

  it.each(["instant", "pending"] as const)("recovers valid booking references from pre-upgrade %s queues", async relay => {
    const directory = mkdtempSync(join(tmpdir(), "along-review-migration-"));
    const open = () => testRuntime(new MockLLMClient([]), { config: { dbPath: join(directory, "test.db"),
      imessage: { ...config.imessage, relay } } });
    let fixture = open();
    const send = (text: string, sender: string, messageId: string) => fixture.imessage.handle({
      text, sender, messageId, conversationId: "dm-" + sender, chatType: "dm",
    }, { queueRelays: true });
    try {
      await send(booking("Private Client"), maya, "first");
      fixture.db.exec("ALTER TABLE outbox DROP COLUMN booking_review_id; ALTER TABLE pending_relays DROP COLUMN booking_review_id");
      fixture.db.close();
      fixture = open();
      if (relay === "instant") expect(await fixture.imessage.outbox("imessage"))
        .toMatchObject([{ toPhone: alex, text: expect.stringMatching(/Booking request #1 needs review/) }]);
      else expect((await send("next messages", alex, "second")).reply).toMatch(/Booking request #1 needs review/);
    } finally {
      if (fixture.db.open) fixture.db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps a failed-to-notify request available in the inbox without emitting a relay", async () => {
    rt = testRuntime(new MockLLMClient([]), { config: { staffChannel: "telegram",
      imessage: { ...config.imessage, contactsOnly: true, contacts: "tg:444=crunch-employee,tg:411=crunch-manager", relay: "instant" } } });
    const outcome = await rt.imessage.handle({
      channel: "telegram", chatType: "dm", sender: "tg:444", conversationId: "telegram:123:444", messageId: "1",
      telegramReady: ["444"], text: booking("Private Client"),
    }, { queueRelays: true });
    expect(outcome.reply).toMatch(/couldn't notify one/i);
    expect(outcome.outbound).toBeUndefined();
    expect(await rt.imessage.outbox("telegram")).toEqual([]);
    const inbox = await rt.imessage.handle({
      channel: "telegram", chatType: "dm", sender: "tg:411", conversationId: "telegram:123:411", messageId: "2",
      telegramReady: ["444", "411"], text: "my inbox",
    }, { queueRelays: true });
    expect(inbox.reply).toMatch(/Booking requests to review[\s\S]*Booking #1/);
    expect(inbox.reply).not.toContain("Private Client");
  });
});

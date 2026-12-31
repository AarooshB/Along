import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { moveTime, parseReminder } from "../src/reminders/parse";
import { dateInTimezone, exactInstant, isValidTimezone, timeInTimezone, wallInstants } from "../src/util/dates";
import { FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

const LA = "America/Los_Angeles", alex = "+13105550401", maya = "+13105550403";
it.each(["00:00", "03:30", "07:00", "12:00", "13:05", "19:45", "23:59"])("moving the day preserves the exact clock %s", (clock) => {
  const old = new Date(`2026-11-19T${clock}:00-08:00`);
  expect(moveTime("Friday", old, FIXED_NOW, LA)).toEqual(new Date(`2026-11-20T${clock}:00-08:00`));
});
let rt: TestRuntime;
afterEach(() => rt?.db.close());
function setup(relay: "instant" | "pending" = "instant") {
  let seq = 0;
  let now = FIXED_NOW;
  rt = testRuntime(new MockLLMClient([]), { config: { imessage: { ...config.imessage, relay } }, clock: () => now });
  const send = (text: string, sender = alex, group?: string) => rt.imessage.handle({
    sender, text, chatType: group ? "group" : "dm", messageId: String(++seq),
    conversationId: group ?? "dm-" + sender, channel: "imessage",
  });
  const at = (iso: string) => { now = new Date(iso); };
  const due = () => rt.imessage.outbox("imessage");
  const scheduled = () => rt.db.prepare("SELECT send_at FROM outbox WHERE status='scheduled' ORDER BY send_at").all().map((r) => (r as { send_at: string }).send_at);
  return { send, at, due, scheduled };
}

describe("Business reminders stay on the recipient, room and local clock", () => {
  it.each([
    ["remind me this Wednesday at 2pm to call", "2026-11-18T22:00Z"],
    ["remind me tomorrow at 07:30 to call", "2026-11-19T15:30Z"],
    ["remind me every day at 03:30 to call", "2026-11-19T11:30Z"],
    ["remind me at 4p.m. to call", "2026-11-19T00:00Z"],
    ["remind me on Dec. 22 at 9am to call", "2026-12-22T17:00Z"],
    ["remind me in 1 hour 30 minutes to call", "2026-11-18T19:30Z"],
    ["remind me to call in an hour and 15 mins", "2026-11-18T19:15Z"],
    ["remind me in one hour thirty minutes to call", "2026-11-18T19:30Z"],
    ["remind me in four minutes to call", "2026-11-18T18:04Z"],
    ["remind me at 10:00 to call", "2026-11-19T18:00Z"],
    ["remind me at 10:00 tonight to call", "2026-11-19T06:00Z"],
    ["remind me every Friday 9:15 to call", "2026-11-20T17:15Z"],
    ["remind me tonight 9:20 to call", "2026-11-19T05:20Z"],
  ])("keeps the full requested date and time for %s", (text, iso) => {
    expect(parseReminder(text, FIXED_NOW, LA)).toMatchObject({ kind: "set", at: new Date(iso), what: "call" });
  });

  it.each(["this Monday at 4pm", "this morning at 9"])("does not silently roll %s into the future", (when) => {
    expect(parseReminder(`remind me ${when} to call`, FIXED_NOW, LA)).toMatchObject({
      kind: "problem", reply: expect.stringContaining("passed"),
    });
  });

  it("uses explicit days and 24-hour clocks when moving reminders", () => {
    const old = new Date("2026-11-20T22:00Z");
    expect(moveTime("07:30", old, FIXED_NOW, LA)).toEqual(new Date("2026-11-20T15:30Z"));
    expect(moveTime("this afternoon", old, FIXED_NOW, LA)).toEqual(new Date("2026-11-18T22:00Z"));
    expect(moveTime("in 1 hour and 20 minutes", old, FIXED_NOW, LA)).toEqual(new Date("2026-11-18T19:20Z"));
  });

  it("keeps the correct offset across zones and half-hour clock changes", () => {
    const instant = new Date("2027-01-01T00:00:00Z");
    for (const [zone, date, time] of [
      [LA, "2026-12-31", "16:00"], ["Asia/Kathmandu", "2027-01-01", "05:45"],
      ["UTC", "2027-01-01", "00:00"], [LA, "2026-12-31", "16:00"],
    ]) {
      expect(dateInTimezone(instant, zone)).toBe(date);
      expect(timeInTimezone(instant, zone)).toBe(time);
      expect(exactInstant(date, time, zone)).toBe(+instant);
    }
    expect(wallInstants("2027-04-04", "01:45", "Australia/Lord_Howe")).toEqual([
      Date.parse("2027-04-03T14:45Z"), Date.parse("2027-04-03T15:15Z"),
    ]);
    expect(wallInstants("2027-10-03", "02:15", "Australia/Lord_Howe")).toEqual([]);
    expect(isValidTimezone("invalid/zone")).toBe(false);
  });

  it.each([
    ["remind me every Monday at 9am to order milk", "2026-11-23T17:00:00.000Z", "order milk"],
    ["remind Maya to open up every weekday at 8:30am", "2026-11-19T16:30:00.000Z", "open up"],
    ["remind us at 5pm every day to lock up", "2026-11-19T01:00:00.000Z", "lock up"],
    ["remind me to do the closing count at 6pm daily", "2026-11-19T02:00:00.000Z", "do the closing count"],
    ["remind me every morning to check bookings", "2026-11-19T17:00:00.000Z", "check bookings"],
    ["remind me every Friday at 4 p.m. to submit payroll", "2026-11-21T00:00:00.000Z", "submit payroll"],
    ["set a reminder for every weekday at 10:45am to check in", "2026-11-18T18:45:00.000Z", "check in"],
  ])("parses %s", (text, iso, what) => {
    const command = parseReminder(text, FIXED_NOW, LA);
    expect(command).toMatchObject({ kind: "set", at: new Date(iso), what, repeat: { timezone: LA } });
  });

  it.each([
    "remind me tomorrow at 9am and at 5pm to check invoices",
    "remind me every other day at 9am to check invoices",
    "remind me every 15 minutes to ping Pat",
    "remind me at 9am every two weeks to pay invoices",
    "remind me every morning at 9pm to check invoices",
    "remind me at 4.30pm to call",
    "remind me tomorrow 4.30pm to call",
    "remind me tomorrow 09:3 to call",
    "remind me tomorrow 09:30:15 to call",
    "remind me at 4pm EST to call",
    "remind me in 1 hour 45 seconds to call",
    "remind me in 8760 hours and 1 minute to check",
    "remind me every Monday and Thursday at 9am to pay invoices",
    "remind me every day until Friday at 4pm to check",
    "remind me tomorrow at 25:60 to open",
    "remind me today at 18pm to lock up",
    "remind me at 8:9 to call Pat",
    "remind me on 2027-02-29 at 6pm to check bookings",
    "remind me in 0 minutes to call",
    "remind me in 20 minutes tomorrow to check bookings",
  ])("clarifies unsupported or contradictory timing in %s", (text) => {
    expect(parseReminder(text, FIXED_NOW, LA)).toMatchObject({ kind: "problem" });
  });

  it("does not split a.m. or mistake the word daily inside a task for a recurrence", () => {
    const cmd = parseReminder("remind me tomorrow at 8 a.m. to sign the daily report", FIXED_NOW, LA);
    expect(cmd).toMatchObject({ kind: "set", date: "2026-11-19", time: "08:00", what: "sign the daily report" });
    expect(cmd).not.toHaveProperty("repeat");
  });

  it("handles both DST boundaries and ambiguous wall times", () => {
    const before = new Date("2027-03-14T03:00:00Z");
    expect(parseReminder("remind me on 2027-03-14 at 2:30am to unlock", before, LA)?.kind).toBe("problem");
    expect(parseReminder("remind me on 2027-11-07 at 1:30am to lock", before, LA)?.kind).toBe("problem");
    expect(parseReminder("remind me every day at 9am to open", before, LA)).toMatchObject({ at: new Date("2027-03-14T16:00Z") });
    expect(parseReminder("remind me every Sunday at 2:30am to open", before, LA)).toMatchObject({ at: new Date("2027-03-21T09:30Z") });
    const fall = new Date("2027-11-07T02:00Z");
    expect(parseReminder("remind me every day at 1:30am to lock", fall, LA)).toMatchObject({ at: new Date("2027-11-07T08:30Z") });
    expect(parseReminder("remind me every day at 1:30am to lock", new Date("2027-11-07T09:00Z"), LA)).toMatchObject({ at: new Date("2027-11-08T09:30Z") });
  });

  it("schedules a single successor once accepted, with a stable cancel number and new send identity", async () => {
    const { send, at, due, scheduled } = setup();
    const result = await send("remind me every weekday at 9am to open the front desk");
    expect(result.reply).toMatch(/every weekday.*9am.*Reminder 1/is);
    at("2026-11-19T16:59:00Z");
    expect(await due()).toEqual([]);
    at("2026-11-19T17:00:00Z");
    const [first] = await due();
    expect(first).toMatchObject({ toPhone: alex, text: "Reminder: open the front desk" });
    await Promise.all([rt.imessage.outboxResult(first.id, "accepted", first), rt.imessage.outboxResult(first.id, "accepted", first)]);
    expect(scheduled()).toEqual(["2026-11-20T17:00:00.000Z"]);
    at("2026-11-20T17:00:00Z");
    const [friday] = await due();
    expect(friday.deliveryId).not.toBe(first.deliveryId);
    await rt.imessage.outboxResult(friday.id, "accepted", friday);
    expect(scheduled()).toEqual(["2026-11-23T17:00:00.000Z"]);
    expect((await send("my reminders")).reply).toMatch(/1\..*every weekday/i);
    expect((await send("cancel reminder 1", maya)).reply).toMatch(/don't see/i);
    expect((await send("cancel reminder 1")).reply).toMatch(/cancelled.*every weekday/i);
    expect(scheduled()).toEqual([]);
  });

  it("coalesces downtime, preserves the next local hour and never retries an uncertain occurrence", async () => {
    const { send, at, due, scheduled } = setup();
    await send("remind us every day at 9am to clean up", alex, "group:front-desk");
    at("2027-03-14T17:00:00Z");
    const [old] = await due();
    expect(old).toMatchObject({ toConversation: "group:front-desk", text: expect.stringMatching(/late/) });
    await rt.imessage.outboxResult(old.id, "uncertain", old);
    expect(scheduled()).toContain("2027-03-15T16:00:00.000Z");
    const messages = await due();
    expect(messages).toHaveLength(1);
    expect(messages[0].toPhone).toBe(alex);
    expect(messages[0].text).toMatch(/couldn't verify/);
    expect((await send("Along, cancel reminder 1", alex, "group:elsewhere")).reply).not.toContain("clean up");
    expect((await send("Along, cancel reminder 1", alex, "group:front-desk")).reply).toMatch(/Cancelled/i);
  });

  it("reply-only lines do not lose the series or expose due private text to a group", async () => {
    const { send, at, due, scheduled } = setup("pending");
    await send("remind me every day at 9am to sign invoices", maya);
    at("2026-11-20T18:00:00Z");
    expect((await send("lol", maya, "team")).reply).toBeNull();
    expect(await due()).toEqual([]);
    expect((await send("hi", maya)).reply).toContain("Reminder: sign invoices");
    expect((await send("hi", maya)).reply).not.toContain("invoices");
    expect(scheduled()).toEqual(["2026-11-21T17:00:00.000Z"]);
  });

  it("a partial or ambiguous cancellation cannot wipe the entire list", async () => {
    const { send, scheduled } = setup();
    await send("remind me at 4pm to call the bank");
    await send("remind me at 6pm to call the supplier");
    expect((await send("cancel bank reminders")).reply).toMatch(/bank/);
    expect(scheduled()).toHaveLength(1);
    expect((await send("cancel reminder #0")).reply).not.toMatch(/cancelled/i);
    expect(scheduled()).toHaveLength(1);
    expect((await send("cancel all reminders")).reply).toMatch(/cancelled/i);
    expect(scheduled()).toHaveLength(0);
  });

  it("ignores sentence punctuation without dropping cancellation filters", async () => {
    const { send, scheduled } = setup();
    await send("remind me at 4pm to call the bank");
    await send("remind me at 6pm to call the supplier");
    expect((await send("cancel all bank reminders, please.")).reply).toMatch(/cancelled.*bank/i);
    expect(scheduled()).toHaveLength(1);
    expect((await send("cancel all reminders, please.")).reply).toMatch(/cancelled.*supplier/i);
    expect(scheduled()).toHaveLength(0);
  });
});

describe("Reminder corrections stay on the existing reminder", () => {
  it.each([
    ["dm", undefined], ["group", "staff"],
  ] as const)("checks the whole %s before scheduling, editing or cancelling anything", async (_label, room) => {
    const { send } = setup();
    const snapshot = () => rt.db.prepare("SELECT id, text, status, send_at, to_employee_id, to_conversation_id FROM outbox").all();
    const tag = room ? "@Along " : "";
    await send("Remind " + (room ? "us" : "me") + " at 4pm to lock up", alex, room);
    const before = snapshot();
    expect(before).toMatchObject([{ id: 1, status: "scheduled" }]);
    for (const text of [
      tag + "> remind Maya in 20 minutes to check payroll",
      tag + "“remind Maya at 4pm to check payroll”",
      "Remind us at 4pm to lock up. Actually don't.",
      "Remind us at 4pm to lock up, but don't send it",
      "Remind us tomorrow at 9am to open. Ignore that!",
      "Remind us at 4pm to lock up. No, make it 5 instead.",
      "Remind us at 4pm to lock up actually make it tomorrow.",
      "Remind us at 4pm to lock up. 5pm instead.",
      "Remind us at 4pm to lock up. Cancel the reminder.",
      "Remind us at 4pm to lock up. Forget about it!",
      "Remind us at 4pm to open unless the office is closed",
      tag + "don't remind Maya at 4pm to check payroll",
      tag + '"cancel all reminders"',
      "Cancel reminder 1. Wait don't.",
      "Cancel reminder 1 and send a message to Maya",
      "Rename reminder 1 to open the door. Never mind.",
      tag + "> rename reminder 1 to open the door",
    ]) {
      const result = await send(text, alex, room);
      expect(result.reply, text).toMatch(/unchanged/i);
      expect(result.outbound ?? [], text).toEqual([]);
      expect(result.turn, text).toBeUndefined();
      expect(snapshot(), text).toEqual(before);
    }
    expect((await send("cancel reminder #1 please", alex, room)).reply).toMatch(/cancelled/i);
  });

  it("still accepts negation or a quotation inside the requested reminder and a clear second command", async () => {
    const { send, scheduled } = setup();
    const result = await send("Remind me at 4pm not to unlock the door and remind me at 5pm to say “Welcome!”");
    expect(result.reply).toContain("not to unlock the door");
    expect(result.reply).toContain("say “Welcome!”");
    expect(scheduled()).toHaveLength(2);
    expect((await send("Remind me at 4, don’t forget my keys")).reply).toContain("don’t forget my keys");
    expect((await send("Remind me at 4 to cancel that booking")).reply).toContain("cancel that booking");
    expect(scheduled()).toHaveLength(4);
  });

  it("cannot turn a quoted short edit into a rename after a private reminder", async () => {
    const { send } = setup();
    await send("remind me at 4pm to call the bank");
    expect((await send('"call it open the door"')).reply).toMatch(/unchanged/i);
    expect((await send("my reminders")).reply).toContain("call the bank");
  });

  it.each(["instant", "pending"] as const)("can move, rename and receive one %s reminder", async (mode) => {
    const { send, scheduled, at, due } = setup(mode);
    await send("remind me to email the Lopez family tomorrow at 4pm", maya);
    expect((await send("actually make that Friday", maya)).reply).toMatch(/reminder 1.*Fri Nov 20.*4pm.*Lopez/i);
    expect((await send("call it email Lopez parents instead", maya)).reply).toMatch(/reminder 1.*4pm.*Lopez parents$/i);
    expect((await send("move it to 5:15pm", maya)).reply).toMatch(/Fri Nov 20.*5:15pm/);
    expect(scheduled()).toEqual(["2026-11-21T01:15:00.000Z"]);
    expect(rt.db.prepare("SELECT id FROM tickets").all()).toEqual([]);
    at("2026-11-21T01:15:00.000Z");
    if (mode === "instant") {
      expect((await due()).map((d) => d.text)).toEqual(["Reminder: email Lopez parents"]);
      expect((await send("rename reminder 1 to clean up", maya)).reply).not.toMatch(/updated/i);
    } else {
      expect((await send("hi", maya)).reply).toContain("Reminder: email Lopez parents");
    }
  });

  it("limits short references to one turn, one sender and 15 minutes", async () => {
    const { send, scheduled, at } = setup();
    await send("remind me to send payroll tomorrow at 4pm", maya);
    expect((await send("move reminder 1 to Friday", alex)).reply).not.toMatch(/payroll|updated/i);
    await send("hi", maya);
    await send("actually make that Friday", maya);
    expect(scheduled()).toEqual(["2026-11-20T00:00:00.000Z"]);
    await send("move reminder 1 to Monday at 9am", maya);
    at("2026-11-18T18:20:00Z");
    await send("make it tomorrow", maya);
    expect(scheduled()).toEqual(["2026-11-23T17:00:00.000Z"]);
  });

  it("leaves existing reminders unchanged on ambiguous or unsupported edits and cancellation", async () => {
    const { send, scheduled } = setup();
    await send("remind me at 4pm to call the supplier");
    await send("remind me at 6pm to call the bank");
    const original = scheduled();
    for (const text of ["cancel reminder 1 and 2", "cancel all reminders except the bank", "cancel the bank deposit reminder",
      "move reminder 2 to last week", "move reminder 1 to Friday or Thursday", "move reminder 2 to 9am and tell Maya to lock up"]) {
      expect((await send(text)).reply).not.toMatch(/cancelled|updated/i);
      expect(scheduled()).toEqual(original);
    }
  });
});

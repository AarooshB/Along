import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateBookings, StaffBookings } from "../src/bookings";
import { config } from "../src/config";
import type { Actor } from "../src/contracts";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { seedOf, testRuntime } from "./helpers";

const manager: Actor = { role: "manager", userId: "m", displayName: "Mel", companyId: "salon" };
const owner: Actor = { ...manager, userId: "o", level: "owner" };
const staff: Actor = { ...manager, role: "employee", userId: "s", displayName: "Sam", level: "lead" };
const coworker: Actor = { ...staff, userId: "w", level: "staff" };
const elsewhere: Actor = { ...manager, companyId: "other" };
const book = "book Nina Patel for a haircut tomorrow at 3pm for 45 minutes";
const time = "2026-11-18T18:00:00Z"; // Wednesday, 10am in Los Angeles.
let db: Database.Database;
let bookings: StaffBookings;
let now: Date;
let timezone: string;
const clock = () => now;
const timezoneOf = vi.fn(async (_companyId: string) => timezone);
let nonce = 0;
type Input = Parameters<StaffBookings["handle"]>[0];
const input = (text: string, actor = manager, props: Partial<Input> = {}): Input =>
  ({ actor, text, chatType: "dm", messageKey: String(++nonce), conversationId: "dm", ...props });

async function ask(text: string, actor = manager, props: Partial<Input> = {}): Promise<string> {
  const output = await bookings.handle(input(text, actor, props));
  expect(output, text).toBeDefined();
  return output!.reply;
}

async function preview(text: string, actor = manager): Promise<string> {
  const reply = await ask(text, actor);
  expect(reply).toContain("Nothing changed yet");
  return reply.match(/CONFIRM CHANGE [0-9A-F]{8}/)![0];
}

beforeEach(() => {
  db = new Database(":memory:");
  migrateBookings(db);
  now = new Date(time);
  timezone = "America/Los_Angeles";
  timezoneOf.mockClear();
  bookings = new StaffBookings({ db, clock, timezoneOf });
});
afterEach(() => db.close());

describe("internal appointments", () => {
  it("cannot commit a booking if persisting its notice fails", async () => {
    const original = input(book, staff);
    await expect(bookings.handle(original, async () => () => { throw new Error("outbox unavailable"); }))
      .rejects.toThrow("outbox unavailable");
    expect(db.prepare("SELECT * FROM staff_bookings").all()).toHaveLength(0);
    expect((await bookings.handle(original))?.reply).toContain("pending");
  });

  it("handles staff texts before the model and keeps requests, replies and codes out of searchable history", async () => {
    const llm = new MockLLMClient([]);
    const rt = testRuntime(llm);
    const send = (text: string, id: string, manager = true, group = false) => rt.imessage.handle({
      sender: manager ? "+13105550401" : "+13105550403", conversationId: group ? "room" : manager ? "mgr" : "staff",
      chatType: group ? "group" : "dm", text, messageId: id,
    });
    try {
      const retries = await Promise.all(Array.from({ length: 8 }, () => send(book, "staff-request", false)));
      expect(new Set(retries.map(r => r.reply)).size).toBe(1);
      expect(retries[0].reply).toContain("#1 · pending");
      expect((await send("confirm booking #1", "confirm")).reply).toContain("#1 · confirmed");
      const preview = await send("cancel booking #1", "preview");
      const code = preview.reply!.match(/CONFIRM CHANGE [0-9A-F]{8}/)![0];
      expect((await send("cancel booking #1", "preview")).reply).toBe(preview.reply);
      const shared = await send(`@Along ${code}`, "group", true, true);
      expect(shared).toMatchObject({ route: "booking", reply: expect.stringMatching(/privacy/) });
      expect(shared.reply).not.toMatch(/Nina|haircut|CHANGE/);
      expect((await send("booking #1", "view", false)).reply).toContain("confirmed");
      expect((await send(code, "apply")).reply).toContain("cancelled");
      expect(rt.db.prepare("SELECT id, status FROM staff_bookings").all()).toEqual([{ id: 1, status: "cancelled" }]);
      for (const chat of ["room", "mgr", "staff"]) expect(rt.memory!.transcript.list("crunch-tutor", chat)).toEqual([]);
      expect(rt.db.prepare("SELECT * FROM staff_texts").all()).toEqual([]);
      expect(llm.callCount).toBe(0);
    } finally {
      rt.db.close();
    }
  });

  it("keeps mixed and incomplete booking requests out of models, history, tasks and reminders", async () => {
    const llm = new MockLLMClient([]);
    const rt = testRuntime(llm, { config: { imessage: { ...config.imessage, relay: "instant" } } });
    const send = (text: string, group = false) => rt.imessage.handle({
      sender: "+13105550401", chatType: group ? "group" : "dm", conversationId: group ? "room" : "dm",
      messageId: String(++nonce), text,
    }, { queueRelays: true });
    try {
      for (const text of [
        "remind me in 30 minutes to clean the desk. " + book,
        "remind the team in 30 minutes to clean the desk and " + book,
        "remind us at 3pm to call Nina Patel about booking #12",
        "remind everyone to call Nina Patel to check her booking",
        "remind the team to check booking #12 (Nina Patel)",
        "remind us in 15 minutes to call Nina Patel re: booking #12",
        "tell everyone about Nina Patel’s appointment",
        "tell everyone we're booking Nina Patel tomorrow at noon",
        "book: Nina Patel haircut at noon", "ask someone to book Nina Patel",
        "create a task to call back about booking #3 for Nina Patel",
        "booking: Nina Patel, nina@example.invalid", "appointment for Nina Patel tomorrow",
        "can someone " + book, "can someone " + book + " and cover my shift?",
        book + " then remind me in 10 minutes to call", book + "\nremind us in an hour to clean up",
        "CONFIRM CHANGE 90ABC123 thanks", "tell everyone CONFIRM CHANGE: 90ABC123",
        "add a task: confirm booking #12 and text Nina Patel",
      ]) {
        expect((await send(text)).route, text).toBe("booking");
        const group = await send("@Along " + text, true);
        expect(group.route, text).toBe("booking");
        expect(group.reply).toMatch(/privacy/);
        expect(group.reply).not.toMatch(/Nina|90ABC123/);
      }
      expect((await send("can someone " + book, true)).route).toBe("booking");
      for (const table of ["staff_bookings", "staff_texts", "outbox", "pending_relays", "tickets", "channel_messages", "conversation_messages"]) {
        expect(rt.db.prepare("SELECT * FROM " + table).all(), table).toEqual([]);
      }
      expect(llm.callCount).toBe(0);
      // The reference number alone is safe in an ordinary private follow-up.
      expect((await send("remind me in 30 minutes to check booking #12")).route).not.toBe("booking");
      expect(rt.db.prepare("SELECT text FROM outbox").all()).toMatchObject([{ text: expect.stringContaining("booking #12") }]);
    } finally {
      rt.db.close();
    }
  });

  it("applies only the complete confirmation from the preview's private provider and thread", async () => {
    const llm = new MockLLMClient([]);
    const rt = testRuntime(llm);
    const send = (text: string, channel: "imessage" | "whatsapp" = "imessage") => rt.imessage.handle({
      channel, sender: "+13105550401", conversationId: "shared-id", messageId: String(++nonce), text,
    });
    try {
      expect((await send("Hey Along, can you please " + book + "?")).reply).toContain("confirmed");
      const change = (await send("cancel booking #1")).reply!.match(/CONFIRM CHANGE [0-9A-F]{8}/)![0];
      const code = change.slice(-8);
      for (const text of [change + " and remind me to call", change + "?", "CONFIRM CHANGE" + code,
        "please " + change, change + "\nthanks", change.slice(0, -1), code, "CONFIRM " + code]) {
        expect(await send(text)).toMatchObject({ route: "booking", reply: expect.stringMatching(/reply privately/i) });
      }
      expect((await send(change, "whatsapp")).reply).toContain("unavailable");
      expect((await send("booking #1")).reply).toContain("confirmed");
      expect((await send(change)).reply).toContain("cancelled");
      for (const table of ["channel_messages", "conversation_messages", "staff_texts", "outbox"]) {
        expect(rt.db.prepare("SELECT * FROM " + table).all()).toEqual([]);
      }
      expect(llm.callCount).toBe(0);
    } finally {
      rt.db.close();
    }
  });

  it("delivers a pending notice on a booking write failure without recording the failed private text", async () => {
    const llm = new MockLLMClient([]);
    const rt = testRuntime(llm, { config: { imessage: { ...config.imessage, relay: "pending" } } });
    try {
      const request = await rt.imessage.handle({ sender: "+13105550403", conversationId: "staff", messageId: "a", text: book });
      expect(request.reply).toContain("notice for a manager");
      rt.db.exec("CREATE TRIGGER fail_booking BEFORE INSERT ON staff_bookings BEGIN SELECT RAISE(ABORT, 'fixture'); END");
      const reply = await rt.imessage.handle({ sender: "+13105550401", conversationId: "mgr", messageId: "b",
        text: book.replace("Nina Patel", "Indigo Coral").replace("3pm", "4pm") });
      expect(reply.reply).toContain("Booking request #1");
      expect(reply.reply).toMatch(/couldn't get that done/i);
      expect(rt.db.prepare("SELECT id FROM staff_bookings").all()).toEqual([{ id: 1 }]);
      expect(rt.db.prepare("SELECT id FROM pending_relays WHERE delivered_at IS NULL").all()).toEqual([]);
      expect(rt.db.prepare("SELECT * FROM channel_messages").all()).toEqual([]);
      expect(JSON.stringify(rt.db.prepare("SELECT * FROM conversation_messages").all())).not.toMatch(/Indigo|Coral|Nina|haircut/);
      expect(llm.callCount).toBe(0);
    } finally {
      rt.db.close();
    }
  });

  it("confirms a manager's booking, lists it in the company zone and keeps the customer offline", async () => {
    const reply = await ask(book);
    expect(reply).toContain("Booked internally");
    expect(reply).toContain("#1 · confirmed · Nina Patel · a haircut · 2026-11-19 15:00–15:45 (45 min)");
    expect(reply).toContain("No customer contacted");
    expect(timezoneOf).toHaveBeenCalledWith("salon");
    expect(await ask("bookings today")).not.toContain("Nina");
    expect(await ask("Show me appointments for Thursday?")).toContain("Nina");
    expect(await ask("bookings on November 19, 2026")).toContain("Nina");
    expect(await ask("upcoming bookings")).toContain("Nina");
    expect(await ask("appointment #1")).toContain("America/Los_Angeles");
    now = new Date("2026-11-19T23:45:00Z");
    expect(await ask("appointments")).not.toContain("Nina");
    expect(await ask("today’s appointments")).toContain("Nina");
    expect(await ask("cancel booking #1")).toContain("already started");
  });

  it("supports explicit pending requests and deduplicates repeated texts", async () => {
    expect(await ask(book, staff)).toContain("A manager must confirm");
    expect(await ask(book.toUpperCase(), staff)).toContain("already pending");
    expect(await ask(book)).toContain("confirm booking #1");
    expect(await ask("pending bookings")).toContain("#1 · pending");
    expect(await ask("pending bookings", staff)).toContain("Nina");
    expect(await ask("pending bookings", coworker)).not.toContain("Nina");
    expect(await ask("booking #1", coworker)).toBe(await ask("booking #77", coworker));
    expect(await ask("confirm booking #1", staff)).toContain("Only a manager");
    expect(await ask("cancel booking #1", staff)).toContain("Only a manager");
    expect(await ask("move booking #1 to Friday at 4pm", staff)).toContain("Only a manager");
    expect(await ask("confirm booking #1", owner)).toContain("confirmed");
    expect(await ask("confirm booking #1")).toContain("already confirmed");
    expect(await ask("pending bookings")).not.toContain("Nina");
    expect(await ask("show booking 1", staff)).toContain("confirmed");
    const busy = await ask("bookings tomorrow", coworker);
    expect(busy).toContain("Busy · 2026-11-19 15:00–15:45");
    expect(busy).not.toMatch(/#1|Nina|haircut/);
    expect(await ask("request a booking for Jay for a trim on Friday at noon for an hour")).toContain("pending");
  });

  it("keeps the recap count and pending list limited to requests a manager can still act on", async () => {
    await ask(book, staff);
    await ask(book.replace("Nina", "Jay").replace("3pm", "4pm"), staff);
    await ask(book, { ...staff, companyId: elsewhere.companyId });
    expect(bookings.pendingCount(manager)).toBe(2);
    expect(bookings.pendingCount(staff)).toBe(0);
    now = new Date("2026-11-19T23:00:00Z"); // First request starts at exactly 3pm.
    expect(await ask("confirm booking #1")).toContain("already started");
    expect(bookings.pendingCount(manager)).toBe(1);
    expect(await ask("pending bookings")).toContain("Jay");
    expect(await ask("pending bookings", staff)).not.toContain("Nina");
    now = new Date("2026-11-20T01:00:00Z");
    expect(bookings.pendingCount(manager)).toBe(0);
    expect(await ask("pending bookings")).toContain("No pending bookings");
    expect(await ask("bookings today")).toContain("Nina");
  });

  it("keeps ownership and notices with the same employee through an account change and login reassignment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "booking-accounts-"));
    const seed = structuredClone(seedOf("crunch-tutor"));
    const boss = "+13105550101", maya = "+13105550103", jordan = "+13105550104";
    const contacts = [boss + "=crunch-manager", maya + "=crunch-tutor/ct-t1", jordan + "=crunch-tutor/ct-t2"].join(",");
    const open = () => testRuntime(new MockLLMClient([]), {
      config: { dbPath: join(dir, "staff.db"), imessage: { ...config.imessage, relay: "pending", contactsOnly: true, contacts } },
      companySeeds: [seed],
    });
    let rt = open();
    const send = async (sender: string, text: string) => (await rt.imessage.handle({
      sender, conversationId: sender, text, messageId: String(++nonce),
    })).reply;
    try {
      expect(await send(maya, book)).toContain("#1 · pending");
      expect(await send(jordan, book.replace("Nina Patel", "Indigo Coral").replace("3pm", "5pm"))).toContain("#2 · pending");
      rt.db.close();
      // Jordan gains a login formerly assigned to Maya. Each keeps their own roster ID and number.
      seed.testUsers.find((u) => u.userId === "crunch-employee")!.employeeId = "ct-t2";
      seed.testUsers.push({ userId: "new-login", employeeId: "ct-t1", displayName: "Maya", role: "employee" });
      rt = open();
      expect(await send(jordan, "booking #1")).not.toContain("Nina");
      expect(await send(jordan, "pending bookings")).not.toContain("Nina");
      expect(await send(jordan, "booking #2")).toContain("Indigo");
      expect(await send(maya, book)).toContain("#1 is already pending");
      expect(await send(boss, "confirm booking #1")).toContain("confirmed");
      expect(await send(boss, "confirm booking #2")).toContain("confirmed");
      const first = await send(maya, "bookings tomorrow");
      expect(first).toMatch(/Nina[\s\S]*Busy[\s\S]*#1 was confirmed/);
      expect(first).not.toMatch(/Indigo|#2/);
      const second = await send(jordan, "bookings tomorrow");
      expect(second).toMatch(/Busy[\s\S]*Indigo[\s\S]*#2 was confirmed/);
      expect(second).not.toMatch(/Nina|#1/);
    } finally {
      if (rt.db.open) rt.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates older requests without guessing who owned a login before the upgrade", async () => {
    const original = { ...staff, employeeId: "staff-1" };
    await ask(book, original);
    db.exec("ALTER TABLE staff_bookings DROP COLUMN created_employee_id; ALTER TABLE staff_booking_changes DROP COLUMN actor_employee_id");
    migrateBookings(db);
    migrateBookings(db);
    expect(await ask("booking #1", { ...original, employeeId: "staff-2" })).not.toContain("Nina");
    expect(await ask("booking #1", manager)).toContain("Nina");
    const code = await preview("cancel booking #1", { ...manager, employeeId: "mgr-1" });
    expect(await ask(code, { ...manager, employeeId: "mgr-2" })).toContain("unavailable");
    expect(await ask(code, { ...manager, employeeId: "mgr-1" })).toContain("cancelled");
  });

  it("does not reserve a slot for a request, then rechecks when confirming", async () => {
    await ask(book, staff);
    expect(await ask(book.replace("Nina", "Jordan"))).toContain("confirmed");
    expect(await ask("confirm booking #1")).toContain("overlaps");
    const move = await preview("reschedule appointment #1 to friday at 10am");
    expect(await ask(move)).toContain("pending");
    expect(await ask("confirm booking #1")).toContain("2026-11-20 10:00–10:45");
    expect(await ask("book Mika for a cut tomorrow at 3:30pm for 1h", staff)).toContain("overlaps");
  });

  it("prevents overlaps in either direction and accepts adjacent appointments", async () => {
    await ask(book);
    for (const slot of ["3pm for 1m", "2:59pm for 2 mins", "3:44pm for 1h", "14:00 for 2 hours"]) {
      expect(await ask(`book Jay for a cut tomorrow at ${slot}`)).toContain("overlaps");
    }
    expect(await ask("book Kai for wash + trim tomorrow at 13:30 for 1h 30m")).toContain("13:30–15:00");
    expect(await ask("book Ana María O’Neal for color tomorrow at 3:45 pm for 1.5h")).toContain("15:45–17:15");
    const list = await ask("list bookings tomorrow");
    expect(list.indexOf("Kai")).toBeLessThan(list.indexOf("Nina"));
    expect(list.indexOf("Nina")).toBeLessThan(list.indexOf("Ana María"));
  });

  it("keeps companies isolated, including identical users, message keys and confirmation codes", async () => {
    await ask(book, manager, { messageKey: "123" });
    expect(await ask("upcoming bookings", elsewhere)).not.toContain("Nina");
    expect(await ask("booking #1", elsewhere)).toBe(await ask("booking #43", elsewhere));
    expect(await ask("cancel booking #1", elsewhere)).toContain("couldn’t find");
    expect(await ask(book.replace("Nina", "Ali"), elsewhere, { messageKey: "123" })).toContain("#2 · confirmed");
    const code = await preview("cancel booking #1");
    expect(await ask(code, elsewhere)).toContain("unavailable");
    expect(await ask(code)).toContain("cancelled");
    expect(await ask("booking #2", elsewhere)).toContain("confirmed");
  });

  it("gives the same group redirect with zero reads of company settings or writes", async () => {
    const replies = new Set<string>();
    for (const text of [book, "booking help", "show booking 1", "appointments today", "confirm booking #3",
      "move booking #1 to tomorrow at noon", "cancel booking #1", "CONFIRM CHANGE ABCDEF12", "book Nina for a cut at noon",
      "book Nina for a haircut", "CONFIRM CHANGE AB123"]) {
      replies.add(await ask(text, manager, { chatType: "group" }));
    }
    expect(replies.size).toBe(1);
    expect([...replies][0]).toMatch(/privacy.*directly/);
    expect(timezoneOf).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM staff_bookings").all()).toEqual([]);
  });

  it("uses durable keys and a shared database across connections and restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "staff-bookings-"));
    const path = join(dir, "test.db");
    const first = new Database(path);
    const second = new Database(path);
    try {
      migrateBookings(first);
      migrateBookings(second);
      const services = [first, second].map((db) => new StaffBookings({ db, clock, timezoneOf }));
      const original = input(book);
      const replies = await Promise.all([services[0].handle(original), services[1].handle(input(book.replace("Nina", "Grace")))]);
      expect(replies.map(r => r?.reply).join("\n")).toMatch(/confirmed[\s\S]*overlaps|overlaps[\s\S]*confirmed/);
      expect(first.prepare("SELECT id FROM staff_bookings").all()).toEqual([{ id: 1 }]);
      const restarted = new StaffBookings({ db: second, clock, timezoneOf });
      const retry = await restarted.handle({ ...original, text: book.replace("3pm", "6pm") });
      expect(retry?.reply).toContain("already processed");
      expect(second.prepare("SELECT id FROM staff_bookings").all()).toEqual([{ id: 1 }]);
    } finally {
      first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("guarded changes", () => {
  beforeEach(async () => { await ask(book); });

  it("previews before cancellation, verifies role and exact DM, then frees the time", async () => {
    const code = await preview("cancel booking #1");
    expect(await ask("booking #1")).toContain("confirmed");
    expect(await ask(code, owner)).toContain("unavailable");
    expect(await ask(code, { ...manager, role: "employee" })).toContain("Only a manager");
    expect(await ask(code, manager, { conversationId: "different" })).toContain("unavailable");
    expect(await ask(code, manager, { chatType: "group" })).toContain("privacy");
    expect(await ask(code.toLowerCase())).toContain("cancelled");
    expect(await ask(code)).toContain("unavailable");
    expect(await ask("confirm booking 1")).toContain("cancelled");
    expect(await ask("upcoming bookings")).not.toContain("Nina");
    expect(await ask(book)).toContain("#2 · confirmed");
  });

  it("binds each preview to the latest proposal and record version", async () => {
    const prior = await preview("cancel booking 1");
    const other = await preview("cancel booking 1", owner);
    const move = await preview("move booking 1 to tomorrow at 3:15pm for 1 hour and 30 minutes");
    expect(await ask(prior)).toContain("unavailable");
    expect(await ask("booking 1")).toContain("15:00–15:45");
    expect(await ask(move)).toContain("15:15–16:45");
    expect(await ask(other, owner)).toContain("unavailable");
    expect(await ask("booking 1")).toContain("confirmed");
  });

  it("rechecks overlaps at commit and keeps the original slot on failure", async () => {
    const move = await preview("move booking 1 to Friday at 4pm");
    await ask("book Drew for shampoo Friday at 4:44pm for 1 min");
    expect(await ask(move)).toContain("overlaps");
    expect(await ask(move)).toContain("unavailable");
    expect(await ask("move booking 1 to Friday at 4pm")).toContain("overlaps");
    expect(await ask("booking 1")).toContain("15:00–15:45");
  });

  it("expires previews after ten minutes, a zone change or when the new start passes", async () => {
    const cancel = await preview("cancel appointment #1");
    now = new Date(now.getTime() + 600_000);
    expect(await ask(cancel)).toContain("expired");
    const code = await preview("move booking 1 to today at 10:11am");
    now = new Date(now.getTime() + 60_000);
    expect(await ask(code)).toContain("expired");
    const another = await preview("cancel booking 1");
    timezone = "America/New_York";
    expect(await ask(another)).toContain("unavailable");
    expect(await ask("booking 1")).toContain("18:00–18:45");
  });
});

describe("dates and routing", () => {
  it("handles local year boundaries, a non-hour offset, overnight overlaps and lists", async () => {
    timezone = "Asia/Kathmandu";
    now = new Date("2026-12-30T19:00:00Z"); // Dec 31, 00:45.
    expect(await ask("book Ren for repair today at 11:30pm for 90m")).toContain("2026-12-31 23:30–2027-01-01 01:00");
    expect(await ask("bookings tomorrow")).toContain("Ren");
    expect(await ask("book Lee for repair Jan 1 at midnight for 1m")).toContain("overlaps");
    expect(await ask("book Lee for repair 1/1 at 01:00 for 1m")).toContain("2027-01-01 01:00");
    expect(await ask("bookings today")).not.toContain("Lee");
    expect(await ask("book Joe for a fitting next Friday at 1 pm for 45m")).toContain("2027-01-08");
  });

  it("rejects skipped and repeated local times, preserving real elapsed minutes across clock changes", async () => {
    for (const time of ["2027-03-14 at 2:30am", "2027-11-07 at 1:30am"]) {
      expect(await ask(`book Jay for delivery ${time} for 30 minutes`)).toContain("skipped or repeated");
    }
    expect(await ask("book Jay for delivery 2027-03-14 at 1:30am for 1h")).toContain("01:30–03:30 (60 min)");
    expect(await ask("book Sue for delivery 2027-03-14 at 3am for 15m")).toContain("overlaps");
    timezone = "Australia/Lord_Howe";
    expect(await ask("book Jay for delivery 2027-04-04 at 1:45am for 30m")).toContain("skipped or repeated");
  });

  it("includes a full 24-hour booking even when the intervening local day is only 23 hours", async () => {
    expect(await ask("book Jay for repair 2027-03-13 at 23:59 for 24h")).toContain("2027-03-15 00:59");
    expect(await ask("bookings 2027-03-15")).toContain("Jay");
    expect(await ask("book Nina for repair 2027-03-15 at 00:58 for 1m")).toContain("overlaps");
    expect(await ask("book Nina for repair 2027-03-15 at 00:59 for 1m")).toContain("confirmed");
    now = new Date("2027-03-15T07:58:00Z");
    expect(await ask("upcoming bookings")).toContain("Jay");
    now = new Date("2027-03-15T07:59:00Z");
    expect(await ask("upcoming bookings")).not.toContain("Jay");
  });

  it("matches the correct day even when a time zone skips midnight", async () => {
    timezone = "America/Santiago";
    expect(await ask("book Jay for delivery 2027-09-04 at 23:20 for 15m")).toContain("confirmed");
    expect(await ask("bookings 2027-09-04")).toContain("Jay");
    expect(await ask("bookings 2027-09-05")).not.toContain("Jay");
  });

  it("gives usable corrections without writing on invalid or speculative input", async () => {
    for (const tail of [
      "2027-02-29 at 3pm for 30m", "March 32 at noon for 1h", "tomorrow at 3 for 45m", "tomorrow at 25:00 for 30m",
      "tomorrow at 9:60am for 15m", "today at 9am for 1h", "tomorrow at 3pm", "tomorrow at 3pm for 0 min",
      "tomorrow at noon for 1.5 min", "tomorrow at noon for 25h", "tomorrow at 3pm for 1h and text Jamie",
      "tomorrow or Friday at noon for 1h", "before Friday at noon for 1h", "maybe Friday at noon for 1h",
      "Monday and Friday at 2pm for 1h", "every Friday at 2pm for 1h", "Thursday Friday at 2pm for 1h",
      "next week at noon for 1h", "tomorrow at noon for 1h\nbook Tom for a trim Friday at noon for 1h",
    ]) {
      expect(await ask(`book Nina for a trim ${tail}`)).toMatch(/try|give|choose|time|calendar/i);
    }
    timezone = "not/a-zone";
    expect(await ask(book)).toContain("company time zone");
    expect(db.prepare("SELECT * FROM staff_bookings").all()).toEqual([]);
  });

  it("does not swallow another day, customer or instruction into the service description", async () => {
    for (const text of [
      "book Nina and Jay for a trim tomorrow at 3pm for 1h",
      "book Nina for a wash and Jay for a trim tomorrow at 3pm for 1h",
      "book Nina for a wash, Jay Smith for a trim tomorrow at 3pm for 1h",
      "book Nina for a wash and move Jay tomorrow at 3pm for 1h",
      "book Nina for a trim and remind Jay tomorrow at 3pm for 1h",
      "book Nina for a wash, text Jamie tomorrow at 3pm for 45m",
      "book Nina for a wash. remind everyone tomorrow at 3pm for 45m",
      "book Nina for a wash depending on staff availability tomorrow at 3pm for 45m",
      "book Nina for a trim March 1 and April 6 at 3pm for 1h",
      "book Nina for a trim 12 March and April 6 at 3pm for 1h",
      "book Nina for a trim 3/1 and 4/6 at 3pm for 1h",
      "book Nina for a trim on the 1st and April 6 at 3pm for 1h",
      "book Nina for a trim in 2 days or April 6 at 3pm for 1h",
      "book Nina for a trim 11am and Friday at 3pm for 1h",
    ]) expect(await ask(text), text).toMatch(/try|give/i);
    expect(db.prepare("SELECT * FROM staff_bookings").all()).toEqual([]);
    expect(await ask("Along, book Nina for a wash and trim on April 6 at 3pm for 1h")).toContain("confirmed");
    expect(await ask("Book Jay for a gear shift adjustment tomorrow at 4pm for 45m")).toContain("confirmed");
  });

  it("leaves unrelated books, reminders, staff shifts, tasks and approvals to existing routes", async () => {
    for (const text of [
      "book recommendations for algebra", "what books are good for the SAT?", "book Sam for a closing shift Friday at 4pm for 3h",
      "add a task to book Nina tomorrow", "remind me to book Nina tomorrow", "send the team a list of bookings", "ask Ali about booking 1",
      "remind us at 9am to check tomorrow's bookings", "add a task to call back about booking #3",
      "remind us to check booking #4 at noon", "remind me to check the booking for Friday at 3pm",
      "remind us to check bookings for the weekend", "create a task to review bookings for March 12",
      "remind me in 15 minutes to call the customer about booking #12", "ask Ali to check appointments for Friday",
      "cancel reminder #1", "cancel #1", "approve", "yes", "confirm", "my shift tomorrow?", "do we need to reschedule the appointment?",
      "bookings are down this month", "appointments have all been confirmed", "book club for the team tomorrow",
      "book a flight for tomorrow at noon", "book me for the morning shift", "book a table for our team tomorrow",
    ]) expect(await bookings.handle(input(text)), text).toBeUndefined();
    expect(timezoneOf).not.toHaveBeenCalled();
  });

  it("keeps long lists paged, ordered and reachable", async () => {
    for (let i = 0; i < 9; i++) await ask(`book Lee for tutoring tomorrow at ${10 + i}:00 for 1h`);
    const first = await ask("appointments tomorrow");
    expect(first).toContain("bookings 2026-11-19 page 2");
    expect(first).not.toContain("#9");
    const second = await ask("bookings 2026-11-19 page 2");
    expect(second).toContain("#9");
    expect(second).not.toContain("#8");
    expect(await ask("upcoming bookings page 2")).toContain("#9");
    expect(await ask("bookings 2026-11-19 page 3")).toContain("No bookings");
  });
});

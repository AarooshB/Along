import { afterEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "../src/channels/outbox";
import { OutboxStore } from "../src/channels/outbox";
import { TaskAlerts } from "../src/reminders/taskAlerts";
import { config } from "../src/config";
import type { CreateTicketInput, Ticket } from "../src/contracts";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { COMPANIES, FIXED_NOW, testRuntime, type TestRuntime, USERS } from "./helpers";

const MAYA = "+13105550101", LENA = "+13105550105", JORDAN = "+13105550102", RETAIL = "+12125550301";
const TELEGRAM = "tg:411";
const done = (id: number) => `Let me know when task #${id} is done`;
const overdue = (id: number) => `Notify me if task #${id} becomes overdue`;
const alertText = (id: number, task: number, kind = "done") => `Task alert ${id} · Task #${task} is ${kind}.`;

let rt: TestRuntime;
afterEach(() => {
  vi.restoreAllMocks();
  rt?.db.close();
});

async function setup(mode: "instant" | "pending" = "instant", staffChannel: Channel = "imessage") {
  let now = +FIXED_NOW, seq = 0;
  const clock = () => new Date(now);
  const llm = new MockLLMClient([]);
  rt = testRuntime(llm, {
    clock, interpreter: null,
    config: {
      staffChannel, accessLevels: COMPANIES.cafe + "/cafe-2=lead",
      imessage: { ...config.imessage, relay: mode, contactsOnly: staffChannel === "telegram",
        contacts: staffChannel === "telegram" ? TELEGRAM + "=cafe-manager" : "" },
    },
  });
  const manager = await rt.resolveActor(USERS.cafeManager);
  const tickets = rt.services.tickets;
  const ctx = rt.serviceContext(manager);
  const create = async (input: Partial<CreateTicketInput> = {}) => (await tickets.createTicket(ctx, {
    title: "Private work " + ++seq, assignee: "Lena Novak", assigneeEmployeeId: "cafe-5", ...input,
  })).ticket;
  const change = async (ticket: Ticket, patch: Parameters<typeof tickets.updateTicket>[1]) =>
    tickets.updateTicket(ctx, { ...patch, ticketId: ticket.id });
  const send = (text: string, sender = staffChannel === "telegram" ? TELEGRAM : LENA, options: {
    channel?: Channel; id?: string; group?: string; ready?: boolean;
  } = {}) => rt.imessage.handle({
    sender, text, messageId: options.id ?? String(++seq), channel: options.channel ?? staffChannel,
    conversationId: options.group ?? "direct-" + sender, chatType: options.group ? "group" : "dm",
    ...(staffChannel === "telegram" ? { telegramReady: options.ready === false ? [] : ["411"] } : {}),
  });
  const watchRows = () => rt.db.prepare("SELECT * FROM task_alerts ORDER BY id").all();
  const makeWorker = () => new TaskAlerts({
    db: rt.db, outbox: new OutboxStore(rt.db, clock), clock, replyOnly: mode === "pending", localTickets: true,
    tickets, identities: rt.services.identities, companyProfile: rt.services.companyProfile,
    registry: rt.registry, messenger: { find: async () => ({ status: "unknown" }), readyHandle: () => undefined },
  });
  return { send, create, change, watchRows, makeWorker, llm,
    at: (instant: string) => { now = +new Date(instant); }, advance: (ms: number) => { now += ms; },
  };
}

describe("Opt-in task alerts", () => {
  it("has replay-safe setup, active list and cancellation scoped to the original linked DM", async () => {
    const { send, create, watchRows, llm } = await setup("pending");
    const task = await create();
    const first = await send(done(task.id), LENA, { id: "opt-in" });
    expect(first).toMatchObject({ route: "briefing", reply: expect.stringMatching(/^Alert 1.*next private reply/) });
    expect((await send(done(task.id), LENA, { id: "opt-in" })).reply).toBe(first.reply);
    expect((await send(done(task.id))).reply).toMatch(/Alert 1 is already set/);
    expect((await send(`Let me know when #${task.id} is done`)).reply).toMatch(/Alert 1 is already set/);
    expect(watchRows()).toHaveLength(1);
    for (const question of ["show my alerts", "What alerts do I have set up?", "What are my alerts?"]) {
      expect((await send(question)).reply).toContain(`Alert 1 · Task #${task.id}`);
    }
    expect((await send("show alert 1")).reply).toContain(`Task #${task.id}`);
    expect((await send("my alerts", MAYA)).reply).toMatch(/no active/i);
    expect((await send("cancel alert 1", MAYA)).reply).toMatch(/couldn't find/i);
    expect((await send("cancel alert 1", RETAIL)).reply).toMatch(/couldn't find/i);
    expect((await send("cancel alert 1")).reply).toBe("Cancelled alert 1.");
    expect((await send("show my alerts")).reply).toMatch(/no active/i);
    expect((await send(done(task.id), LENA, { id: "opt-in" })).reply).toBe(first.reply);
    expect((await send(done(task.id))).reply).toMatch(/Alert 2 is set/);
    expect(watchRows()).toHaveLength(2);
    expect(llm.callCount).toBe(0);
    expect(await rt.services.tickets.getTicket(rt.serviceContext(await rt.resolveActor(USERS.cafeManager)), task.id)).toEqual(task);
    expect(rt.memory!.transcript.list(COMPANIES.cafe, "direct-" + LENA)).toEqual([]);
  });

  it("does not read an unauthorized ticket, accept a group request or act on ambiguity and quotes", async () => {
    const { send, create, watchRows, llm } = await setup();
    const task = await create({ assignee: "Maya Chen", assigneeEmployeeId: "cafe-1" });
    const own = await create();
    const retail = await rt.resolveActor(USERS.retailManager);
    const other = (await rt.services.tickets.createTicket(rt.serviceContext(retail), {
      title: "Other company", assignee: "Owner", assigneeEmployeeId: retail.employeeId,
    })).ticket;
    expect((await send(done(task.id))).reply).toMatch(/couldn't find/);
    expect((await send(done(other.id))).reply).toMatch(/couldn't find/);
    expect((await send("Along, " + done(own.id), LENA, { group: "staff" })).reply).toBeNull();
    expect((await send(done(own.id), LENA, { group: "staff" })).reply).toBeNull();
    for (const text of [
      "Alert me if a task becomes overdue", `“${done(own.id)}”`, `Notify Maya when task #${own.id} is done`,
      done(own.id) + "\nClose the task too", "Notify me if task #99999999999999999 becomes overdue",
      overdue(own.id) + " on Friday",
    ]) {
      expect((await send(text)).reply, text).toContain("Choose one task number");
    }
    rt.registry.unregister("list_tickets");
    expect((await send(done(own.id))).reply).toMatch(/can't read tasks/);
    expect(watchRows()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it("permits named lead and manager watches but retires watches when the assignment or permission changes", async () => {
    const { send, create, change, watchRows } = await setup();
    const task = await create();
    expect((await send(`Let me know when Priya completes task #${task.id}`, MAYA)).reply).toMatch(/doesn't match/);
    expect((await send(`Let me know when Lena completes task #${task.id}`, MAYA)).reply).toMatch(/^Alert 1 is set/);
    expect((await send(`Notify me when Lena marks task #${task.id} as done`, JORDAN)).reply).toMatch(/^Alert 2 is set/);
    expect((await send(done(task.id))).reply).toMatch(/^Alert 3 is set/);
    await change(task, { ticketId: task.id, assignee: "Priya Patel", assigneeEmployeeId: "cafe-3" });
    await change(task, { ticketId: task.id, assignee: "Lena Novak", assigneeEmployeeId: "cafe-5" });
    await change(task, { ticketId: task.id, status: "done" });
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect(watchRows()).toMatchObject(Array.from({ length: 3 }, () => ({ stopped_at: expect.any(String) })));
    expect((await send(done(task.id), MAYA)).reply).toContain("already done");

    const next = await create();
    expect((await send(done(next.id), MAYA)).reply).toMatch(/^Alert 4 is set/);
    rt.db.prepare("UPDATE users SET role = 'employee' WHERE user_id = ?").run(USERS.cafeManager);
    await change(next, { ticketId: next.id, status: "done" });
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect(watchRows().at(-1)).toMatchObject({ stopped_at: expect.any(String) });
  });

  it("keeps pending deliveries private, consumes a bounded page, and never loses the overflow", async () => {
    const { send, create, change, watchRows } = await setup("pending");
    const tasks: Ticket[] = [];
    for (let i = 0; i < 4; i++) {
      const task = await create();
      tasks.push(task);
      await send(done(task.id));
    }
    for (const task of tasks) await change(task, { ticketId: task.id, status: "done" });
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect((await send("my alerts", MAYA)).reply).not.toContain("Task alert");
    expect((await send(done(tasks[0].id), LENA, { group: "staff" })).reply).toBeNull();
    const [first, replay] = await Promise.all([
      send("next messages", LENA, { id: "poll-one" }), send("next messages", LENA, { id: "poll-one" }),
    ]);
    expect(replay.reply).toBe(first.reply);
    for (let i = 0; i < 3; i++) expect(first.reply).toContain(alertText(i + 1, tasks[i].id));
    expect(first.reply).not.toContain(alertText(4, tasks[3].id));
    expect((await send("next messages")).reply).toContain(alertText(4, tasks[3].id));
    expect((await send("next messages")).reply).not.toContain("Task alert");
    expect(watchRows()).toMatchObject(Array.from({ length: 4 }, () => ({ stopped_at: expect.any(String) })));
    expect(rt.memory!.transcript.list(COMPANIES.cafe, "direct-" + LENA).every(row => !row.text.includes("Task alert"))).toBe(true);
  });

  it("queues only once across workers, keeps the delivery key over lease recovery and never crosses channels", async () => {
    const { send, create, change, makeWorker, advance } = await setup();
    const task = await create();
    await send(done(task.id), LENA, { channel: "whatsapp" });
    expect((await send("my alerts", LENA, { channel: "imessage" })).reply).toMatch(/no active/);
    expect((await send("cancel alert 1", LENA, { channel: "imessage" })).reply).toMatch(/couldn't find/);
    await change(task, { ticketId: task.id, status: "done" });
    await Promise.all([makeWorker().enqueueDue("whatsapp"), makeWorker().enqueueDue("whatsapp")]);
    expect(rt.db.prepare("SELECT id FROM outbox WHERE kind = 'task_alert'").all()).toHaveLength(1);
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect(await rt.imessage.outbox("whatsapp", 2, true)).toEqual([]);
    const claims = await Promise.all([rt.imessage.outbox("whatsapp"), rt.imessage.outbox("whatsapp")]);
    const [first] = claims.flat();
    expect(claims.flat()).toEqual([{ id: first.id, deliveryId: first.deliveryId, attempt: 1,
      channel: "whatsapp", toPhone: LENA, text: alertText(1, task.id) }]);
    advance(181_000);
    const [recovered] = await rt.imessage.outbox("whatsapp");
    expect(recovered).toEqual({ ...first, attempt: 2 });
    await expect(rt.imessage.outboxResult(first.id, "accepted", { ...first, fromListener: true })).rejects.toThrow(/claim/);
    await rt.imessage.outboxResult(recovered.id, "accepted", recovered);
    await rt.imessage.outboxResult(recovered.id, "accepted", recovered);
    expect(await rt.imessage.outbox("whatsapp")).toEqual([]);
    expect(rt.memory!.transcript.list(COMPANIES.cafe, "whatsapp:" + LENA)).toEqual([]);
  });

  it("rechecks the original recipient and the ticket after enqueueing without sending to a replacement contact", async () => {
    const { send, create, change, makeWorker } = await setup();
    const first = await create();
    await send(done(first.id));
    await change(first, { ticketId: first.id, status: "done" });
    await makeWorker().enqueueDue("imessage");
    rt.db.prepare("UPDATE phone_contacts SET user_id = ? WHERE phone = ?").run(USERS.cafeManager, LENA);
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect(rt.db.prepare("SELECT status FROM outbox").all()).toEqual([{ status: "cancelled" }]);

    rt.db.prepare("UPDATE phone_contacts SET user_id = ? WHERE phone = ?").run(USERS.cafeEmployee, LENA);
    const second = await create();
    await send(done(second.id));
    await change(second, { ticketId: second.id, status: "done" });
    await makeWorker().enqueueDue("imessage");
    await change(second, { ticketId: second.id, status: "open" });
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect((await send("my alerts")).reply).toContain(`Task #${second.id}`);
    await change(second, { ticketId: second.id, status: "done" });
    expect(await rt.imessage.outbox("imessage")).toMatchObject([{ toPhone: LENA, text: alertText(2, second.id) }]);
  });

  it("keeps the watch through a temporary task read failure", async () => {
    const { send, create, change, advance } = await setup();
    const task = await create();
    await send(done(task.id));
    await change(task, { ticketId: task.id, status: "done" });
    const read = vi.spyOn(rt.services.tickets, "getTicket").mockRejectedValueOnce(new Error("Temporary read failure"));
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect((await send("my alerts")).reply).toContain(`Task #${task.id}`);
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    advance(60_000);
    expect(await rt.imessage.outbox("imessage")).toMatchObject([{ toPhone: LENA, text: alertText(1, task.id) }]);
  });

  it("recognizes already overdue and missing deadlines, follows extensions and retires a closed task", async () => {
    const { send, create, change, makeWorker, at } = await setup();
    const missing = await create();
    const past = await create({ dueDate: "2026-11-17" });
    expect((await send(overdue(missing.id))).reply).toMatch(/needs a deadline/);
    expect((await send(overdue(past.id))).reply).toMatch(/already overdue/);
    const task = await create({ dueDate: "2026-11-18", dueTime: "10:05" });
    expect((await send(overdue(task.id))).reply).toMatch(/becomes overdue/);
    at("2026-11-18T18:05:00Z");
    await makeWorker().enqueueDue("imessage");
    await change(task, { ticketId: task.id, dueTime: "10:15" });
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    at("2026-11-18T18:14:59Z");
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    at("2026-11-18T18:15:00Z");
    const [item] = await rt.imessage.outbox("imessage");
    expect(item.text).toBe(alertText(1, task.id, "overdue"));
    await rt.imessage.outboxResult(item.id, "accepted", item);
    const future = await create({ dueDate: "2026-11-19" });
    await send(overdue(future.id));
    await change(future, { ticketId: future.id, status: "done" });
    at("2026-11-24T00:00Z");
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
  });

  it.each([
    ["2027-03-14", "02:30", "2027-03-14T09:59:50Z", "2027-03-14T10:00:00Z"],
    ["2027-11-07", "01:30", "2027-11-07T08:29:50Z", "2027-11-07T08:30:00Z"],
    ["2027-03-14", null, "2027-03-15T06:59:50Z", "2027-03-15T07:00:00Z"],
  ])("uses the actual local deadline boundary for %s %s", async (dueDate, dueTime, before, boundary) => {
    const { send, create, at } = await setup();
    const task = await create({ dueDate, dueTime });
    await send(overdue(task.id));
    at(before);
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    at(boundary);
    expect(await rt.imessage.outbox("imessage")).toMatchObject([{ toPhone: LENA, text: alertText(1, task.id, "overdue") }]);
  });

  it("pins the original event time for Telegram consent even after the ticket title changes", async () => {
    const { send, create, change, at } = await setup("instant", "telegram");
    const task = await create();
    expect((await send(done(task.id), TELEGRAM, { ready: false })).reply).toContain("/start");
    expect((await send(done(task.id))).reply).toMatch(/^Alert 1 is set/);
    at("2026-11-18T18:02:00Z");
    await change(task, { ticketId: task.id, status: "done" });
    at("2026-11-18T20:30:00Z");
    await change(task, { ticketId: task.id, title: "Internal title with no bearing on consent" });
    const [claim] = await rt.imessage.outbox("telegram");
    expect(claim).toMatchObject({ toTelegramUserId: "411", scheduledAt: "2026-11-18T18:02:00.000Z", text: alertText(1, task.id) });
    expect(claim.toPhone ?? claim.toConversation ?? claim.recurring).toBeUndefined();
    await rt.imessage.outboxResult(claim.id, "failed", claim);
    expect((await send("my alerts")).reply).toMatch(/no active/);
  });

  it("caps active alerts and accepts a new one after cancellation", async () => {
    const { send, create, watchRows } = await setup("pending");
    for (let i = 0; i < 10; i++) expect((await send(done((await create()).id))).reply).toMatch(/^Alert \d+ is set/);
    const extra = await create();
    expect((await send(done(extra.id))).reply).toMatch(/10 active task alerts/);
    expect(watchRows()).toHaveLength(10);
    await send("cancel alert 4");
    expect((await send(done(extra.id))).reply).toMatch(/^Alert 11 is set/);
  });
});

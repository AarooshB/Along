import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestStore } from "../src/channels/requests";
import { config } from "../src/config";
import type { TicketStatus } from "../src/contracts";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { FIXED_NOW, svcCtx, testRuntime, type TestRuntime, USERS } from "./helpers";

const alex = "+13105550401", maya = "+13105550403", jordan = "+13105550404";
let rt: TestRuntime;
afterEach(() => { vi.restoreAllMocks(); rt?.db.close(); });
function setup(relay: "instant" | "pending" = "instant") {
  let now = FIXED_NOW, seq = 0;
  const llm = new MockLLMClient([]);
  rt = testRuntime(llm, { clock: () => now, config: { imessage: { ...config.imessage, relay } } });
  const send = (text: string, sender = maya, group = false, id = String(++seq)) => rt.imessage.handle({
    text, sender, conversationId: group ? "room" : "dm-" + sender,
    messageId: id, chatType: group ? "group" : "dm",
  });
  const create = async (title: string, assigneeEmployeeId: string | null = "ct-t1", dueDate?: string, dueTime?: string, status?: TicketStatus) =>
    (await rt.services.tickets.createTicket(await svcCtx(rt, USERS.crunchManager), {
      title, assignee: "Maya", assigneeEmployeeId, dueDate, dueTime, status,
    })).ticket;
  const at = (iso = "2026-11-19T17:00Z") => { now = new Date(iso); };
  const due = () => rt.imessage.outbox("imessage");
  const pending = () => rt.db.prepare("SELECT * FROM outbox WHERE status='scheduled'").all();
  return { send, create, at, due, pending, llm };
}

describe("Opt-in private work checks", () => {
  it("my day shows only the sender's active assignments, ordered by local deadline, even for a manager", async () => {
    const { send, create, llm, pending } = setup();
    await create("Stock shelves");
    await create("Send invoices", "ct-t1", "2026-11-19", "15:20", "in_progress");
    await create("Finish receipts", "ct-t1", "2026-11-18");
    await create("Check desk", "ct-t1", "2026-11-18", "09:30");
    await create("Open shop", "ct-t1", "2026-11-17");
    await create("Already done", "ct-t1", "2026-11-17", "09:00", "done");
    await create("Shared task", null);
    await create("Manager payroll", "ct-owner");
    for (let i = 0; i < 105; i++) await create("Other " + i, "ct-t2");
    await rt.services.tickets.createTicket(await svcCtx(rt, USERS.cafeManager), {
      title: "Other tenant", assignee: "Maya", assigneeEmployeeId: "ct-t1",
    });
    const own = await send("my day");
    expect(own.reply).toMatch(/overdue.*Open shop.*Check desk.*9:30am.*today.*Finish receipts.*upcoming.*Send invoices.*3:20pm.*Stock shelves/is);
    expect(own.reply).not.toMatch(/Other|Manager payroll|Already done|Shared task/);
    const manager = await send("my day", alex);
    expect(manager.reply).toContain("Manager payroll");
    expect(manager.reply).not.toMatch(/desk|Other|Shared task|shelves/);
    expect(llm.callCount).toBe(0);
    expect(pending()).toHaveLength(0);
    expect(rt.memory!.transcript.list("crunch-tutor", "dm-" + maya)).toHaveLength(0);
  });

  it.each(["my tasks every weekday at 9am", "remind me every day at 9am to check my tasks"])(
    "builds fresh work at delivery and reuses reminder listing, idempotency and cancellation for %s", async (text) => {
      const { send, at, due, create, pending, llm } = setup();
      const old = await create("Obsolete item");
      const saved = await send(text, maya, false, "first");
      expect(saved.reply).toMatch(/9am.*Reminder 1/is);
      expect((await send(text, maya, false, "first")).reply).toBe(saved.reply);
      expect(pending()).toHaveLength(1);
      expect((await send("my reminders")).reply).toMatch(/1\..*tasks/i);
      await rt.services.tickets.updateTicket(await svcCtx(rt, USERS.crunchManager), { ticketId: old.id, status: "done" });
      await create("New assignment");
      at("2026-11-19T16:59:59Z");
      expect(await due()).toEqual([]);
      at();
      const [item, ...other] = await due();
      expect(item).toMatchObject({ toPhone: maya, text: expect.stringContaining("New assignment") });
      expect(other).toEqual([]);
      expect(item.text).not.toContain("Obsolete");
      await rt.imessage.outboxResult(item.id, "accepted", item);
      expect(pending()).toHaveLength(1);
      expect(JSON.stringify(pending())).not.toContain("New assignment");
      expect((await send("cancel reminder 1")).reply).toMatch(/cancelled/i);
      expect(pending()).toHaveLength(0);
      expect(llm.callCount).toBe(0);
    });

  it("limits named checks to leads and managers, delivers only to the requester, and rechecks permissions", async () => {
    const { send, create, at, due, pending, llm } = setup();
    await create("Maya inventory");
    const ask = "check Maya’s tasks every day at 9am";
    expect((await send(ask, jordan)).reply).toMatch(/lead or manager/i);
    expect((await send("@Along " + ask, alex, true)).reply).toMatch(/DM/i);
    expect((await send("@Along my day", maya, true)).reply).toMatch(/DM/i);
    expect(pending()).toEqual([]);
    rt.local!.directory.setLevel("crunch-tutor", "ct-t2", "lead");
    expect((await send(ask, jordan)).reply).toMatch(/Reminder 1/);
    expect((await send(ask, alex)).reply).toMatch(/Reminder 2/);
    at();
    const both = await due();
    expect(both.map(x => x.toPhone)).toEqual([jordan, alex]);
    for (const msg of both) {
      expect(msg.text).toContain("Maya inventory");
      await rt.imessage.outboxResult(msg.id, "accepted", msg);
    }
    rt.local!.directory.setLevel("crunch-tutor", "ct-t2", "staff");
    at("2026-11-20T17:00Z");
    const next = await due();
    expect(next.map(x => x.toPhone)).toEqual([alex]);
    expect(pending()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it("checks a named teammate's work once in a permitted DM, without creating a reminder", async () => {
    const { send, create, pending, llm } = setup();
    await create("Maya inventory");
    await create("Someone else's paperwork", "ct-t2");
    expect((await send("check Maya’s tasks", alex)).reply).toContain("Maya inventory");
    expect((await send("review Maya's tasks", jordan)).reply).toMatch(/lead or manager/i);
    rt.local!.directory.setLevel("crunch-tutor", "ct-t2", "lead");
    const lead = await send("track Maya Patel’s tasks", jordan);
    expect(lead.reply).toContain("Maya inventory");
    expect(lead.reply).not.toContain("paperwork");
    expect((await send("@Along check Maya’s tasks", alex, true)).reply).toMatch(/DM me/);
    rt.registry.unregister("list_tickets");
    expect((await send("check Maya's tasks", alex)).reply).toMatch(/permissions/i);
    expect(pending()).toEqual([]);
    expect(llm.callCount).toBe(0);
  });

  it("shows a reply-only briefing once, only on a DM, and never puts work details in searchable chat", async () => {
    const { send, at, create, pending, due } = setup("pending");
    expect((await send("my tasks every day at 9am")).reply).toMatch(/next.*message/i);
    await create("Private item");
    at();
    expect(await due()).toEqual([]);
    expect((await send("hi", maya, true)).reply).toBeNull();
    expect((await send("hi", jordan)).reply).not.toContain("Private item");
    const reply = await send("hi", maya, false, "delivery");
    expect(reply.reply).toContain("Private item");
    expect((await send("hi", maya, false, "delivery")).reply).toBe(reply.reply);
    expect((await send("hi")).reply).not.toContain("Private item");
    expect(pending()).toHaveLength(1);
    expect(JSON.stringify(rt.memory!.transcript.list("crunch-tutor", "dm-" + maya))).not.toContain("Private item");
  });

  it("does not reveal results when policy changes", async () => {
    const { send, create, at, due, pending } = setup();
    await create("Sensitive material");
    await send("my tasks every day at 9am");
    rt.registry.unregister("list_tickets");
    expect((await send("my day")).reply).not.toContain("Sensitive material");
    expect((await send("my tasks every day at 8am")).reply).not.toMatch(/Reminder \d/);
    at();
    expect(await due()).toEqual([]);
    expect(pending()).toHaveLength(0);
  });
  it("shows counts of unanswered questions only for the requester and never repeats their contents", async () => {
    const { send, due, at } = setup();
    const requests = new RequestStore(rt.db, () => FIXED_NOW);
    const base = { fromEmployeeId: "ct-owner", fromName: "Alex", toEmployeeId: "ct-t1", toName: "Maya",
      dates: [], kind: "question" as const, text: "Private question" };
    requests.open("crunch-tutor", base);
    requests.open("crunch-tutor", { ...base, fromEmployeeId: "ct-t1", toEmployeeId: "ct-owner", text: "Private followup" });
    const { request } = requests.open("crunch-tutor", { ...base, text: "Resolved question" });
    requests.markSeen("crunch-tutor", [request.id]);
    requests.answer("crunch-tutor", request.id, "ct-t1", "yes", "yes");
    const own = (await send("my day")).reply;
    expect(own).toMatch(/1 question needs your reply.*1 waiting on others/is);
    expect(own).not.toContain("Private");
    await send("check Maya's tasks every day at 11am", alex);
    at("2026-11-18T19:00Z");
    const [item] = await due();
    expect(item.text).not.toMatch(/question|Private|others/i);
    rt.registry.unregister("message_person");
    expect((await send("my day")).reply).not.toMatch(/question|others/i);
  });

  it("understands a daily briefing with the sender's chosen time and avoids duplicate subscriptions", async () => {
    const { send, at, pending, create, due, llm } = setup();
    expect((await send("send me a daily briefing at 8:15am")).reply).toMatch(/8:15am.*Reminder 1/i);
    expect((await send("every day at 8:15am check my tasks")).reply).toMatch(/already.*Reminder 1/i);
    expect(pending()).toHaveLength(1);
    await create("Morning briefing");
    at("2026-11-19T16:15Z");
    expect(await due()).toMatchObject([{ toPhone: maya, text: expect.stringContaining("Morning briefing") }]);
    expect(llm.callCount).toBe(0);
  });

  it("a long overdue list cannot push today's work and upcoming tasks out of the digest", async () => {
    const { send, create } = setup();
    for (let i = 0; i < 15; i++) await create("Overdue item " + i, "ct-t1", "2026-11-17");
    await create("Send report", "ct-t1", "2026-11-18");
    await create("Follow up", "ct-t1", "2026-11-19");
    const result = await send("my day");
    expect(result.reply).toMatch(/overdue.*send report.*follow up/is);
    expect(result.reply?.length).toBeLessThan(1500);
  });

  it.each(["pending", "instant"] as const)("rechecks identity after a slow read on %s", async (mode) => {
    const { create, send, at, due, pending } = setup(mode);
    await create("Payroll information");
    await send("my tasks every day at 9am");
    const read = rt.services.tickets.listVisibleTickets!.bind(rt.services.tickets);
    vi.spyOn(rt.services.tickets, "listVisibleTickets").mockImplementationOnce(async (ctx, filter) => {
      const rows = await read(ctx, filter);
      rt.local!.directory.addContact({ phone: maya, companyId: "crunch-tutor", userId: USERS.crunchManager });
      return rows;
    });
    at();
    if (mode === "pending") expect((await send("hi")).reply).not.toContain("Payroll information");
    else expect(await due()).toEqual([]);
    expect(pending()).toHaveLength(0);
  });

  it("does not append the same briefing twice when 'my day' arrives just as it is due", async () => {
    const { send, at, create, pending } = setup("pending");
    await send("my tasks every day at 9am");
    await create("One copy");
    at();
    expect((await send("my day")).reply?.match(/One copy/g)).toHaveLength(1);
    expect(pending()).toMatchObject([{ send_at: "2026-11-20T17:00:00.000Z" }]);
  });

  it("transient data failure doesn't discard a subscription or block another message", async () => {
    const { send, create, at, due, pending } = setup();
    await send("my tasks every day at 9am");
    await send("remind me tomorrow at 9am to call");
    await create("Recover me");
    vi.spyOn(rt.services.tickets, "listVisibleTickets").mockRejectedValueOnce(new Error("read failed"));
    at();
    expect(await due()).toMatchObject([{ text: "Reminder: call" }]);
    expect(pending()).toHaveLength(1);
    at("2026-11-19T17:01Z");
    expect(await due()).toMatchObject([{ text: expect.stringContaining("Recover me") }]);
  });

  it.each(["telegram", "whatsapp"] as const)("delivers only to the initiating %s DM with a fresh identity", async channel => {
    const telegram = channel === "telegram", sender = telegram ? "tg:444" : maya;
    let now = FIXED_NOW;
    rt = testRuntime(new MockLLMClient([]), { clock: () => now, config: { staffChannel: channel,
      imessage: { ...config.imessage, contactsOnly: true, contacts: sender + "=crunch-employee", relay: "instant" } } });
    const inbound = (messageId: string, text: string, ready = true) => rt.imessage.handle({
      channel, sender, conversationId: channel + ":sender", messageId, chatType: "dm", text,
      ...(telegram ? { telegramReady: ready ? ["444"] : [] } : {}),
    });
    const schedule = "my tasks every weekday at 8:15am";
    if (telegram) expect((await inbound("0", schedule, false)).reply).toMatch(/start/);
    expect((await inbound("1", schedule)).reply).toMatch(/8:15am.*Reminder 1/i);
    now = new Date("2026-11-19T16:15Z");
    expect(await rt.imessage.outbox("imessage")).toEqual([]);
    const [item] = await rt.imessage.outbox(channel);
    expect(item).toMatchObject(telegram ? { toTelegramUserId: "444" } : { toPhone: maya });
    expect(item.toConversation).toBeUndefined();
    expect(item.text).toMatch(/no open assignments/i);
    await rt.imessage.outboxResult(item.id, "accepted", item);
    expect((await inbound("2", "cancel reminder 1")).reply).toMatch(/cancelled/i);
  });

  it("an on-demand daily briefing, a retracted schedule and a group request never subscribe anyone", async () => {
    const { send, create, pending } = setup();
    await create("Private item");
    expect((await send("show me my daily briefing")).reply).toContain("Private item");
    expect((await send("my tasks every day at 9am. Actually don't.")).reply).not.toContain("Private item");
    expect((await send("@Along remind me every day at 9am to check my tasks", maya, true)).reply).toMatch(/DM me/);
    expect((await send("remind Maya every day at 9am to check my tasks", alex)).reply).not.toContain("Private item");
    expect(pending()).toHaveLength(0);
  });
});

describe("Private reminders tied to an assigned task", () => {
  it.each(["instant", "pending"] as const)("reads the latest task in %s mode, then stops when done", async mode => {
    const { send, at, create, due, pending, llm } = setup(mode);
    const task = await create("Check inventory", "ct-t1", "2026-11-19", "13:00");
    const ctx = await svcCtx(rt, USERS.crunchManager);
    const result = await send(`Remind me about task #${task.id} every weekday at 9am`);
    expect(result.reply).toMatch(/weekday.*9am.*stop.*done.*assigned.*Reminder 1/is);
    expect((await send(`Remind me every weekday at 9am to check ticket #${task.id}`)).reply).toMatch(/already.*Reminder 1/i);
    expect(pending()).toHaveLength(1);
    expect((await send("my reminders")).reply).toContain(`task #${task.id}`);
    await rt.services.tickets.updateTicket(ctx, { ticketId: task.id, title: "Call the supplier", status: "in_progress", dueTime: "15:30" });
    at();
    let text;
    if (mode === "instant") {
      const [item] = await due();
      expect(item.toPhone).toBe(maya);
      text = item.text;
      await rt.imessage.outboxResult(item.id, "accepted", item);
    } else text = (await send("any pending questions?")).reply;
    expect(text).toMatch(/#1.*Call the supplier.*in progress.*3:30pm/is);
    expect(text).not.toMatch(/Check inventory|1pm/);
    expect(JSON.stringify(pending())).not.toMatch(/Call the supplier|Check inventory/);
    expect(pending()).toHaveLength(1);
    await rt.services.tickets.updateTicket(ctx, { ticketId: task.id, status: "done" });
    at("2026-11-20T17:00Z");
    if (mode === "instant") expect(await due()).toEqual([]);
    else expect((await send("any pending questions?")).reply).not.toMatch(/Call the supplier|task #1/i);
    expect(pending()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it.each(["reassigned", "permission removed", "deleted"] as const)("retires the task check silently when %s", async change => {
    const { send, at, create, due, pending } = setup();
    const task = await create("Sensitive title");
    const ctx = await svcCtx(rt, USERS.crunchManager);
    expect((await send(`Remind me about task #${task.id} every day at 9am until it's done`)).reply).toContain("Reminder 1");
    if (change === "reassigned") await rt.services.tickets.updateTicket(ctx, {
      ticketId: task.id, assignee: "Jordan", assigneeEmployeeId: "ct-t2", title: "Now confidential",
    });
    if (change === "permission removed") rt.registry.unregister("list_tickets");
    if (change === "deleted") rt.db.prepare("DELETE FROM tickets WHERE id = ?").run(task.id);
    at();
    expect(await due()).toEqual([]);
    expect(pending()).toHaveLength(0);
    expect(await due()).toEqual([]);
  });

  it("won't show or schedule someone else's task, a completed task or a task in another company", async () => {
    const { send, create, pending } = setup();
    const own = await create("Private title");
    const completed = await create("Completed title", "ct-t1", undefined, undefined, "done");
    const cross = (await rt.services.tickets.createTicket(await svcCtx(rt, USERS.cafeManager), {
      title: "Cross-company title", assignee: "Maya", assigneeEmployeeId: "ct-t1",
    })).ticket;
    const ask = (id: number) => `Remind me about task #${id} every day at 9am`;
    for (const [id, person] of [[own.id, alex], [completed.id, maya], [cross.id, maya], [999, maya]] as const) {
      const reply = (await send(ask(id), person)).reply;
      expect(reply).toMatch(/assigned to you/i);
      expect(reply).not.toMatch(/title|Reminder \d/i);
    }
    const read = vi.spyOn(rt.services.tickets, "getTicket");
    expect((await send("@Along " + ask(own.id), maya, true)).reply).toMatch(/DM me/);
    rt.registry.unregister("list_tickets");
    expect((await send(ask(own.id))).reply).not.toMatch(/title|Reminder \d/i);
    expect(read).not.toHaveBeenCalled();
    expect(pending()).toEqual([]);
  });

  it("keeps ordinary prose and one-time requests as plain reminders", async () => {
    const { send, pending } = setup();
    const read = vi.spyOn(rt.services.tickets, "getTicket");
    for (const text of [
      "Remind me about task #7 tomorrow at 9am",
      "Remind me every day at 9am to ask about task #7",
      "Remind me every day at 9am to review the task list",
    ]) expect((await send(text)).reply).toMatch(/I'll remind you/i);
    expect(read).not.toHaveBeenCalled();
    expect(pending()).toHaveLength(3);
    expect(JSON.stringify(pending())).not.toContain("ticketId");
  });

  it("doesn't mistake a task number for the ID of an unrelated reminder", async () => {
    const { send, create, pending } = setup();
    const task = await create("Own task");
    expect((await send("remind me every day at noon to take a walk")).reply).toContain("Reminder 1");
    expect((await send(`remind me about task #${task.id} every weekday at 9am`)).reply).toContain("Reminder 2");
    expect((await send(`cancel reminder for task #${task.id}`)).reply).toMatch(/cancelled.*task #1/i);
    expect(pending()).toMatchObject([{ id: 1, text: "Reminder: take a walk" }]);
    expect((await send("cancel reminder #1")).reply).toMatch(/cancelled.*walk/i);
    expect(pending()).toEqual([]);
  });
});

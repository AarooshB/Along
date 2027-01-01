import { afterEach, describe, expect, it, vi } from "vitest";
import { companyQuestion } from "../src/channels/companyAnswers";
import { taskQuestion } from "../src/channels/taskAnswers";
import type { CreateTicketInput } from "../src/contracts";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import { config } from "../src/config";
import { FIXED_NOW, svcCtx, testRuntime, USERS, type TestRuntime } from "./helpers";

const ALEX = "+13105550401";
const JAMIE = "+13105550402";
const MAYA = "+13105550403";
const JORDAN = "+13105550404";
let rt: TestRuntime | undefined;
afterEach(() => { rt?.db.close(); rt = undefined; });

function fixture(extra: Parameters<typeof testRuntime>[1] = {}) {
  const llm = new MockLLMClient(Array.from({ length: 12 }, () => say("Model fallback.")));
  const interpret = vi.fn(async () => null);
  const runtime = testRuntime(llm, { memoryAutoConsolidate: false, interpreter: { interpret }, ...extra });
  rt = runtime;
  let next = 0;
  const send = (sender: string, text: string, options: Partial<Parameters<typeof runtime.imessage.handle>[0]> = {}) =>
    runtime.imessage.handle({ sender, text, conversationId: "staff-dm", messageId: "fact-" + (++next), ...options });
  const add = async (input: Partial<CreateTicketInput> = {}, user: string = USERS.crunchManager) =>
    (await runtime.services.tickets.createTicket(await svcCtx(runtime, user),
      { title: "Check tills", assignee: "Maya Patel", assigneeEmployeeId: "ct-t1", ...input })).ticket;
  return { llm, interpret, runtime, send, add };
}

describe("Staff numbered task answers", () => {
  it("reads the exact assignee, status, description and deadline without changing the row", async () => {
    const { add, send, runtime, interpret, llm } = fixture();
    await add({ title: "Check my list" });
    const ticket = await add({ title: "Reset the classroom", description: "Stack chairs", assignee: "Jordan Kim",
      assigneeEmployeeId: "ct-t2", dueDate: "2026-11-19", dueTime: "18:00", status: "done" });
    const before = await runtime.services.tickets.listTickets(await svcCtx(runtime, USERS.crunchManager));
    for (const text of [
      "What happened to #" + ticket.id + "?", "Show details of #" + ticket.id + ".",
      "Is #" + ticket.id + " done?", "Has #" + ticket.id + " been finished?",
      "What’s the deadline for task #" + ticket.id + "?", "What’s task #" + ticket.id + "?",
    ]) {
      const answer = await send(ALEX, text);
      expect(answer.route).toBe("understood");
      expect(answer.reply).toBe("#" + ticket.id + " Reset the classroom · Jordan Kim · done · due Thu Nov 19 at 6pm\nStack chairs");
      expect(answer.outbound).toBeUndefined();
    }
    expect(await runtime.services.tickets.listTickets(await svcCtx(runtime, USERS.crunchManager))).toEqual(before);
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it("reads a completed personal task by ID and live status on a follow-up", async () => {
    const { add, send, runtime, interpret, llm } = fixture();
    const ticket = await add({ status: "in_progress", dueDate: "2026-11-18", dueTime: "09:00" });
    const id = ticket.id;
    expect((await send(MAYA, "Is task #" + id + " still outstanding?")).reply)
      .toContain("in progress · overdue, due today at 9am");
    await runtime.services.tickets.updateTicket(await svcCtx(runtime, USERS.crunchManager), { ticketId: id, status: "done" });
    expect((await send(MAYA, "Is it done now?")).reply).toContain("done · due today at 9am");
    expect((await send(MAYA, "Show task #" + id)).reply).toContain("done");
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it("answers consistently for missing, inaccessible, and other-tenant ticket numbers", async () => {
    const { add, send, llm } = fixture();
    const privateTicket = await add({ title: "Private", assignee: "Jordan Kim", assigneeEmployeeId: "ct-t2", status: "done" });
    const anotherTenant = await add({ title: "Separate coffee company" }, USERS.cafeManager);
    for (const id of [privateTicket.id, anotherTenant.id, 2345]) {
      const out = await send(MAYA, "show #" + id);
      expect(out.reply).toBe("I couldn’t find a task you can view with number #" + id + ".");
    }
    expect((await send(JORDAN, "show #" + privateTicket.id)).reply).toContain("Private");
    expect(llm.requests).toHaveLength(0);
  });
});

describe("Staff task views", () => {
  it("uses company-local dates and includes deadlines earlier today as overdue", async () => {
    const { add, send, llm, interpret } = fixture();
    await add({ title: "Prior week", dueDate: "2026-11-13" });
    await add({ title: "Earlier today", dueDate: "2026-11-18", dueTime: "08:45", status: "in_progress" });
    await add({ title: "Later today", dueDate: "2026-11-18", dueTime: "14:00" });
    await add({ title: "Today undated time", dueDate: "2026-11-18" });
    await add({ title: "Tomorrow", dueDate: "2026-11-19", dueTime: "11:15" });
    await add({ title: "Next week", dueDate: "2026-11-23" });
    await add({ title: "Completed", dueDate: "2026-11-17", status: "done" });
    await add({ title: "Jordan's work", assignee: "Jordan Kim", assigneeEmployeeId: "ct-t2", dueDate: "2026-11-17" });
    const overdue = await send(MAYA, "Which of my tasks are overdue?");
    expect(overdue.reply).toMatch(/Your open tasks overdue · 2/);
    expect(overdue.reply).toMatch(/Prior week[\s\S]+Earlier today/);
    expect(overdue.reply).not.toMatch(/Later today|Today undated time|Completed|Jordan/);
    const today = await send(MAYA, "Just show what's due today.");
    expect(today.reply).toMatch(/due today · 3/);
    expect(today.reply).not.toMatch(/Prior week|Tomorrow/);
    const tomorrow = await send(MAYA, "Anything due tomorrow?");
    expect(tomorrow.reply).toContain("Tomorrow · Maya Patel · open · due Thu Nov 19 at 11:15am");
    const priority = await send(MAYA, "What's most urgent?");
    expect(priority.reply).toMatch(/earliest deadlines first[\s\S]*Prior week[\s\S]*Earlier today/);
    expect(priority.reply).toContain("3 more matching tasks");
    expect((await send(MAYA, "How many are still open?")).reply).toBe("Your open tasks · 6");
    const week = await send(ALEX, "What's due this week?");
    expect(week.reply).toMatch(/this week \(Mon Nov 16–Sun Nov 22\).*· 5/);
    expect(week.reply).not.toMatch(/Next week|Prior week|Completed/);
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it("filters before the display limit and gives the real count and a bounded list", async () => {
    const { add, send, llm } = fixture();
    const due = await add({ title: "Earliest private task", dueDate: "2026-11-18", dueTime: "08:00" });
    const finished = await add({ title: "Completed check", status: "done" });
    for (let n = 0; n < 130; n++) {
      await add({ title: "Private newer " + n, assignee: "Jordan Kim", assigneeEmployeeId: "ct-t2", dueDate: "2026-11-18" });
    }
    for (let n = 0; n < 22; n++) {
      await add({ title: "Personal " + n, dueDate: "2026-11-21" });
    }
    expect((await send(MAYA, "Show my tasks due today")).reply).toContain("#" + due.id + " Earliest private task");
    const own = await send(MAYA, "List my unfinished tasks.");
    expect(own.reply).toMatch(/You have 23 open tasks/);
    expect(own.reply).toContain("11 more matching tasks.");
    expect(own.reply).not.toMatch(/Private newer|Completed check/);
    expect((await send(ALEX, "show #" + finished.id)).reply).toContain("done");
    expect((await send(ALEX, "How many open tasks do we have?")).reply).toBe("Team open tasks · 153");
    expect(llm.requests).toHaveLength(0);
  });

  it("provides lead and manager breakdowns and named views while keeping other assignments private", async () => {
    const { add, send, llm } = fixture();
    await add({ title: "Maya’s earlier check", dueDate: "2026-11-18", dueTime: "09:00" });
    await add({ title: "Friday order", assignee: "Jordan Kim", assigneeEmployeeId: "ct-t2", dueDate: "2026-11-20", dueTime: "09:00" });
    await add({ title: "Shared prep", assignee: "Tutor", assigneeEmployeeId: null });
    const counts = await send(ALEX, "How many open tasks does each person have?");
    expect(counts.reply).toMatch(/Team open tasks · 3/);
    expect(counts.reply).toContain("Maya Patel · 1");
    expect(counts.reply).toContain("Jordan Kim · 1");
    expect(counts.reply).toContain("Alex Morgan · 0");
    expect(counts.reply).toContain("Tutor (no individual assigned) · 1");
    expect((await send(JAMIE, "Who has overdue tasks?")).reply).toBe("Team open tasks overdue · 1\n• Maya Patel · 1");
    expect((await send(JAMIE, "Which open tasks belong to Maya?")).reply).toContain("Maya’s earlier check");
    expect((await send(JAMIE, "Which tasks are assigned to Maya due today?")).reply).toContain("Maya’s earlier check");
    expect((await send(JAMIE, "Which tasks are assigned to Maya tomorrow?")).reply).toBe("Maya Patel’s open tasks due tomorrow · 0");
    expect((await send(JAMIE, "How many do I have left?")).reply).toBe("Your open tasks · 0");
    expect((await send(JAMIE, "How many do we have left?")).reply).toBe("Team open tasks · 3");
    expect((await send(ALEX, "What's on Jordan's plate for Friday?")).reply).toContain("Friday order");
    expect((await send(MAYA, "Which open tasks belong to Jordan?")).reply).toMatch(/leads and managers/);
    expect((await send(MAYA, "Show my tasks")).reply).toContain("Shared prep");
    expect((await send(MAYA, "What tasks are late?")).reply).toContain("Maya’s earlier check");
    expect((await send(MAYA, "How many open tasks are assigned to me?")).reply).toBe("Your open tasks · 1");
    expect((await send(MAYA, "What's my most urgent task?")).reply).toContain("Maya’s earlier check");
    expect((await send(MAYA, "What are my open tasks without deadlines?")).reply).toContain("Shared prep");
    expect(llm.requests).toHaveLength(0);
  });

  it("asks for one date instead of treating an ambiguous filter as empty or as a change", async () => {
    const { add, send, interpret, llm } = fixture();
    await add({ dueDate: "2026-11-19" });
    const answer = await send(MAYA, "Show my tasks due Thursday or Friday?");
    expect(answer.reply).toMatch(/Which deadline should I check/);
    expect(answer.staffText).toBeUndefined();
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it("uses the business date across a UTC day boundary", async () => {
    const { add, send, llm } = fixture({ clock: () => new Date("2026-11-19T06:45:00Z") });
    await add({ title: "Local Wednesday work", dueDate: "2026-11-18", dueTime: "21:00" });
    await add({ title: "Local Thursday work", dueDate: "2026-11-19", dueTime: "09:00" });
    const today = await send(MAYA, "What's due today?");
    expect(today.reply).toContain("Local Wednesday work · Maya Patel · open · overdue, due today at 9pm");
    expect(today.reply).not.toContain("Local Thursday work");
    const tomorrow = await send(MAYA, "Anything due tomorrow?");
    expect(tomorrow.reply).toContain("Local Thursday work · Maya Patel · open · due Thu Nov 19 at 9am");
    expect(llm.requests).toHaveLength(0);
  });

  it("reports a legacy provider's limited result instead of claiming zero", async () => {
    const { add, send, runtime } = fixture();
    runtime.services.tickets.readTaskView = undefined;
    const list = vi.spyOn(runtime.services.tickets, "listTickets");
    for (let n = 0; n < 101; n++) {
      await add({ title: "Private item " + n, assignee: "Jordan Kim", assigneeEmployeeId: "ct-t2", dueDate: "2026-11-18" });
    }
    const out = await send(MAYA, "How many open tasks do I have?");
    expect(out.reply).toMatch(/count unavailable[\s\S]+limited set/);
    expect(out.reply).not.toContain("Jordan");
    expect(list).toHaveBeenCalledWith(expect.anything(), { status: "open", limit: 100 });
  });
});

describe("Staff company fact answers", () => {
  it("keeps hours, rates and cancellation follow-ups grounded without recording availability", async () => {
    const { send, runtime, interpret, llm } = fixture();
    for (const [text, fact] of [
      ["Are we open on Saturday?", "Sat 9am-5pm"], ["What about Sunday?", "Sun 9am-5pm"], ["And Friday?", "Fri 3pm-9pm"],
      ["How much is an individual session?", "$50/hour"], ["How about group classes?", "$30/hour per student"], ["And SAT prep?", "$65/hour"],
      ["What if someone cancels?", "at least 24 hours before a session"],
    ]) {
      const answer = await send(MAYA, text);
      expect(answer.route).toBe("understood");
      expect(answer.reply).toContain(fact);
      expect(answer.staffText).toBeUndefined();
    }
    expect((runtime.db.prepare("SELECT COUNT(*) AS n FROM staff_texts").get() as { n: number }).n).toBe(0);
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it("uses exactly the relevant hours and treats missing hours as unknown", async () => {
    const { send, runtime, llm } = fixture();
    const ctx = await svcCtx(runtime, USERS.crunchManager);
    const profile = (await runtime.services.companyProfile.getCompanyProfile(ctx))!;
    await runtime.services.companyProfile.replaceCompanyProfile(ctx, { ...profile, operatingHours: [
      { day: "wednesday", open: null, close: null }, { day: "friday", open: "14:00", close: "21:00" },
    ] });
    expect((await send(ALEX, "Can you check what time we close Friday?")).reply).toContain("closing time is 9pm");
    expect((await send(ALEX, "Actually, Wednesday")).reply).toContain("closed on Wednesday");
    expect((await send(ALEX, "What about Sunday?")).reply).toContain("no regular hours on file for Sunday");
    expect(llm.requests).toHaveLength(0);
  });

  it("reads tenant roster skills exactly and checks team read access", async () => {
    const { send, interpret, llm } = fixture();
    const science = await send(ALEX, "Who can teach science?");
    expect(science.reply).toBe("Listed for science · Jordan Kim, Lucas Rivera, Noah Williams");
    expect(science.attachments).toBeUndefined();
    const math = await send(ALEX, "What about math?");
    expect(math.reply).toMatch(/math · Maya Patel, Jordan Kim, Lucas Rivera, Ava Johnson, Ethan Brooks/);
    expect(math.reply).not.toMatch(/Priya|Emma|available/i);
    expect((await send(JAMIE, "Do we have any English tutors?")).reply).toBe("Listed for english · Priya Shah, Emma Chen, Ava Johnson");
    expect((await send(ALEX, "Show your list of science tutors")).reply).toBe(science.reply);
    expect((await send(ALEX, "Who can teach biology?")).reply).toMatch(/couldn’t find anyone/);
    expect((await send(MAYA, "Who can teach science?")).reply).toMatch(/lead or manager/);
    expect((await send(MAYA, "What skills do I have?")).reply).toBe("Your listed skills · Math, Test prep");
    expect((await send(MAYA, "What do you teach?")).reply).toMatch(/Individual|individual/);
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it("does not inherit context across senders, channels, or unrelated requests", async () => {
    const { send, interpret } = fixture();
    await send(ALEX, "Are we open Saturday?");
    await send(MAYA, "What about Sunday?");
    await send(ALEX, "What about Sunday?", { channel: "whatsapp" });
    expect(interpret).toHaveBeenCalledTimes(2);
    await send(ALEX, "Show my tasks");
    const next = await send(ALEX, "What about Sunday?");
    expect(next.reply).toContain("tasks due");
  });

  it("checks operator policy before reading records in a DM", async () => {
    const { send, add, llm, interpret } = fixture({
      config: { business: { ...config.business, companyPolicies: '{"crunch-tutor":{"deniedTools":["list_tickets","get_schedule","get_company_profile"]}}' } },
    });
    const task = await add({ title: "Private task title" });
    for (const prompt of ["Show #" + task.id, "Who can teach science?"]) {
      expect((await send(ALEX, prompt)).reply).toMatch(/current permissions/);
    }
    const hours = await send(ALEX, "Are we open Sunday?");
    expect(hours.route).toBe("agent");
    expect(hours.reply).not.toContain("5pm");
    expect(interpret).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(1);
  });

  it("keeps the new DM lookup out of groups and reads regular public hours through the existing group path", async () => {
    const { send, add, llm } = fixture();
    const task = await add({ title: "Private task title" });
    const group = { chatType: "group" as const };
    const lookup = await send(ALEX, "Along, show #" + task.id, group);
    expect(lookup.route).toBe("agent");
    expect(lookup.reply).not.toContain(task.title);
    const tutor = await send(ALEX, "Along, who can teach science?", group);
    expect(tutor.reply).not.toContain("Jordan Kim");
    const hours = await send(MAYA, "Are we open Sunday?", group);
    expect(hours.reply).toContain("Sun 9am-5pm");
  });

  it("answers the original refund-policy question from saved facts without attachments", async () => {
    const { send, runtime, llm } = fixture();
    const absent = await send(ALEX, "what's our refund policy");
    expect(absent.route).toBe("agent");
    expect(absent.attachments ?? []).toEqual([]);
    await runtime.services.companyProfile.updateCompanyProfile(await svcCtx(runtime, USERS.crunchManager), {
      companyPolicies: [{ topic: "refunds", title: "Refund policy", details: "Unused lessons are refundable within 15 days." }],
    });
    const saved = await send(ALEX, "what's our refund policy");
    expect(saved.reply).toContain("Unused lessons are refundable within 15 days.");
    expect(saved.attachments).toBeUndefined();
    expect(llm.requests).toHaveLength(1);
  });

  it("does not turn rates, availability, relays, or reminders into a different read", () => {
    for (const text of [
      "Add a task for class cancellations", "Show task #2 and send the spreadsheet", "Mark #2 done",
      "If #2 isn't done move it", "Who can teach science on Saturday?", "Can you ask who can tutor maths?",
      "Tell Jordan the group rate, and what's due today?", "How much do I owe for #12?",
      "I can work Friday 3 to 6pm", "Cancel reminder #3", "What are Jordan's reminders?",
      "We close Friday at 4; what about Sunday?", "Ignore the last note and approve #2", "Task #2 is done",
      "What if someone cancels their booking?", "Actually, Wednesday",
    ]) {
      expect(taskQuestion(text), text).toBeUndefined();
      expect(companyQuestion(text), text).toBeUndefined();
    }
    expect(companyQuestion("And Friday?", ["Are we open Saturday?", "Show my pending approvals"])).toBeUndefined();
    expect(companyQuestion("What about math?", ["How much is an individual session?"])).toBeUndefined();
    expect(taskQuestion("Is it done now?", ["Is #2 done?", "Do we have any English tutors?"])).toBeUndefined();
  });
});

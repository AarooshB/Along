import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import { callTools, MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { COMPANIES, seedOf, testRuntime, type TestRuntime, toolCtx, USERS } from "./helpers";

let rt: TestRuntime;
afterEach(() => {
  vi.restoreAllMocks();
  rt?.db.close();
});

const late = new Date("2026-11-19T01:22:00Z"); // Wednesday 5:22pm at Crunch Tutor, Thursday in UTC.
function start(steps: ScriptStep[], policy = {}, interpret = false) {
  const llm = new MockLLMClient(steps);
  rt = testRuntime(llm, {
    interpreter: interpret ? { interpret: async () => null } : null, memoryAutoConsolidate: false, clock: () => late,
    config: {
      defaultTimezone: "UTC",
      imessage: { ...config.imessage, relay: "instant" },
      business: { ...config.business, companyPolicies: JSON.stringify({ [COMPANIES.crunch]: policy }) },
    },
  });
  const send = (text: string, group = true) => rt.imessage.handle({
    conversationId: group ? "staff" : "private", sender: "+13105550401", text,
    chatType: group ? "group" : "dm", messageId: "test",
  });
  return { llm, send };
}

describe("Information available in the staff room", () => {
  it("respects company restrictions on direct profile answers", async () => {
    const { send } = start([say("Please check with the owner.")], { deniedTools: ["get_company_profile"] }, true);
    const out = await send("What's our pricing?", false);
    expect(out.reply).not.toContain("$50");
    expect(out.route).toBe("agent");
  });

  it.each(["imessage", "whatsapp"] as const)("keeps colliding private and provider IDs outside %s room history and search", async (channel) => {
    const { llm } = start([callTools(["search_memory", { query: "payroll" }]), say("I found the group note.")]);
    let seq = 0;
    const post = (text: string, conversationId: string, chatType: "dm" | "group", provider = channel, sender = "+13105550401") =>
      rt.imessage.handle({ channel: provider, conversationId, sender, text, chatType, messageId: "m" + ++seq });
    expect((await post("Remind me in 15 minutes to review payroll SECRET_DM", "desk", "dm")).route).toBe("understood");
    expect((await post("Remind me in 20 minutes to review payroll SECRET_PREFIX", "group:" + channel + ":desk", "dm")).route).toBe("understood");
    await post("My payroll note SECRET_ROOM", "other", "group");
    await post("My payroll note SECRET_PROVIDER", "desk", "group", channel === "whatsapp" ? "imessage" : "whatsapp");
    await post("My payroll note SHARED_STAFF", "desk", "group", channel, "+13105550403");
    const out = await post("@Along what did we say earlier about payroll?", "desk", "group");
    expect(out.turn?.toolResults[0]).toMatchObject({ tool: "search_memory", ok: true });
    for (const records of [llm.requests, out.turn?.toolResults]) {
      expect(JSON.stringify(records)).toContain("SHARED_STAFF");
      expect(JSON.stringify(records)).not.toContain("SECRET_");
    }
  });

  it.each(["unknown", "ambiguous"])("does not turn an %s assignee error into a directory listing", async (kind) => {
    const { send, llm } = start([
      callTools(["create_ticket", { title: "Check chairs", assignee: "Pat" }]), say("Done."),
    ], { deniedTools: ["get_company_profile", "get_schedule"] });
    if (kind === "ambiguous") {
      const candidates = seedOf(COMPANIES.crunch).employees.slice(0, 2);
      vi.spyOn(rt.services.employees, "resolveEmployee").mockResolvedValue({ status: "ambiguous", candidates });
    }
    const out = await send("Create a task for Pat to check chairs");
    expect(out.turn?.toolResults[0]).toMatchObject({ tool: "create_ticket", ok: false });
    expect(out.reply).toMatch(/teammate/i);
    const prompt = llm.requests[0].messages[0].content;
    expect(prompt).toMatch(/Team: Alex, Jamie, Maya, Jordan/);
    expect(JSON.stringify([llm.requests, out.reply])).not.toMatch(/Alex Morgan|Maya Patel|Administrative Coordinator|Owner\/Manager|Test prep|Staff: /);
    expect(rt.db.prepare("SELECT id FROM tickets").all()).toEqual([]);
  });

  it("keeps a manager's richer staff directory in private conversations", async () => {
    const { send, llm } = start([say("I can check.")]);
    await send("How does the tutoring team divide its work?", false);
    expect(llm.requests[0].messages[0].content).toContain("Maya Patel (Tutor, Math, Test prep)");
  });

  it("answers a manager's exact tutor question from recorded skills", async () => {
    const { send, llm } = start([]);
    const out = await send("Who teaches test prep?", false);
    expect(out.reply).toBe("Listed for test prep · Maya Patel, Priya Shah, Ethan Brooks");
    expect(out.attachments).toBeUndefined();
    expect(llm.callCount).toBe(0);
  });

  it("asks for a full name without suggesting other employees in a group reminder", async () => {
    const { send, llm } = start([]);
    const candidates = seedOf(COMPANIES.crunch).employees.slice(0, 2);
    vi.spyOn(rt.services.employees, "resolveEmployee").mockResolvedValue({ status: "ambiguous", candidates });
    const out = await send("@Along remind Pat in 5 minutes to check chairs");
    expect(out.reply).toMatch(/full name/);
    expect(out.reply).not.toMatch(/Morgan|Fox/);
    expect(llm.callCount).toBe(0);
    expect(rt.db.prepare("SELECT id FROM outbox").all()).toEqual([]);
  });
});

describe("Date lookups respect the permissions of the source records", () => {
  it.each(["deniedTools", "requireApproval", "turnScope"])("cannot derive an opening hour from a ticket deadline under %s", async (key) => {
    start([], key === "turnScope" ? {} : { [key]: ["get_company_profile"] });
    const ctx = await toolCtx(rt, USERS.crunchManager, { userMessage: "Create a task for Maya to check chairs tomorrow one hour before opening" });
    ctx.actor = { ...ctx.actor, directMessage: true };
    if (key === "turnScope") ctx.allowedTools = ["create_ticket"];
    const create = (fields = {}) => rt.registry.execute("create_ticket", { title: "Check chairs", assignee: "Maya", ...fields }, ctx);
    expect(await create()).toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(rt.db.prepare("SELECT id FROM tickets").all()).toEqual([]);
    ctx.conversation!.userMessage = "Create a task for Maya to check chairs tomorrow at 2pm";
    expect(await create({ dueDate: "2026-11-19", dueTime: "14:00" })).toMatchObject({ ok: true });
  });

  it.each(["deniedTools", "requireApproval"])("keeps %s reads out of both the prompt and date results", async (key) => {
    const { llm } = start([say("What date?")], {
      [key]: ["get_company_profile", "list_tickets", "get_schedule", "search_memory"],
    });
    const ctx = await toolCtx(rt, USERS.crunchManager);
    ctx.actor = { ...ctx.actor, directMessage: true };
    ctx.now = late;
    ctx.sessionId = "imessage:staff-dm";
    const schedule = vi.spyOn(rt.services.scheduling, "getDraft");
    const tickets = vi.spyOn(rt.services.tickets, "listTickets");
    const memory = vi.spyOn(rt.memory!.recall, "render");
    await rt.harness.handleMessage({ actor: ctx.actor, sessionId: ctx.sessionId, text: "What date is it here?" });
    const system = llm.requests[0].messages[0].content;
    expect(system).toContain("2026-11-18");
    expect(system).toContain("Current local time: 17:22");
    expect(system).not.toMatch(/America\/Los_Angeles|Individual tutoring|15:00-21:00|Crunch Tutor/);
    expect(memory).not.toHaveBeenCalled();
    const date = (args: object) => rt.registry.execute("date_time", args, ctx);
    const now = await date({ op: "now" });
    expect(now.ok && now.output).toEqual({ date: "2026-11-18", time: "17:22", weekday: "Wednesday" });
    const tomorrow = await date({ op: "resolve", text: "tomorrow" });
    expect(tomorrow.ok && tomorrow.output).toMatchObject({ date: "2026-11-19" });
    const between = await date({ op: "between", to: "tomorrow" });
    expect(between.ok && between.output).toEqual({ from: "2026-11-18", to: "2026-11-19", days: 1, weeks: 0.14 });
    for (const args of [
      { op: "hours" }, { op: "until" }, { op: "until", event: "next_shift" }, { op: "until", event: "next_task_due" },
    ]) {
      expect(await date(args)).toMatchObject({ ok: false, errorType: "permission_denied" });
    }
    expect(schedule).not.toHaveBeenCalled();
    expect(tickets).not.toHaveBeenCalled();
  });

  it("does not use an unauthorized source as a fallback when an allowed lookup finds nothing", async () => {
    start([], { deniedTools: ["get_schedule"] });
    const ctx = await toolCtx(rt, USERS.crunchEmployee);
    const schedule = vi.spyOn(rt.services.scheduling, "getDraft");
    const none = await rt.registry.execute("date_time", { op: "until", event: "next_task_due" }, ctx);
    expect(none.ok && none.output).toMatchObject({ found: false });
    expect(await rt.registry.execute("date_time", { op: "until", event: "next_shift" }, ctx))
      .toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(schedule).not.toHaveBeenCalled();
  });

  it("applies explicit turn scope to indirect event reads", async () => {
    start([callTools(["date_time", { op: "until", event: "next_shift" }]), say("Please send a date.")]);
    const actor = await rt.resolveActor(USERS.crunchManager);
    const schedule = vi.spyOn(rt.services.scheduling, "getDraft");
    const turn = await rt.harness.handleMessage({ actor, sessionId: "limited", allowedTools: ["date_time"],
      text: "How many days until my next shift?" });
    expect(turn.toolResults[0]).toMatchObject({ tool: "date_time", ok: false, errorType: "permission_denied" });
    expect(schedule).not.toHaveBeenCalled();
  });

  it("does not fall back from an unavailable group task to a shift", async () => {
    start([]);
    const ctx = await toolCtx(rt, USERS.crunchManager);
    ctx.actor = { ...ctx.actor, group: { channel: "imessage", conversationId: "desk" } };
    const schedule = vi.spyOn(rt.services.scheduling, "getDraft");
    const tickets = vi.spyOn(rt.services.tickets, "listTickets");
    const result = await rt.registry.execute("date_time", { op: "until", event: "next_task_due" }, ctx);
    expect(result).toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(schedule).not.toHaveBeenCalled();
    expect(tickets).not.toHaveBeenCalled();
  });
});

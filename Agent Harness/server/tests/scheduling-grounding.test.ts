import { afterEach, describe, expect, it } from "vitest";
import type { SolverProblem } from "../src/adapters/scheduling";
import { config } from "../src/config";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, NEXT_MONDAY, svcCtx, testRuntime, USERS, type TestRuntime } from "./helpers";

let rt: TestRuntime | undefined;
afterEach(() => { rt?.db.close(); rt = undefined; });

const period = { weekStart: NEXT_MONDAY, periodEnd: "2026-11-29" };

describe("manager scheduling requests", () => {
  it("assigns each date and permitted window to its own named person when the model adds the wrong restrictions", async () => {
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {
      ...period,
      unavailability: [{ employee: "Nora", weekday: "thursday" }, { employee: "Sam Ortiz", weekday: "tuesday" }],
      availabilityLimits: [{ employee: "Nora", weekday: "thursday", start: "14:00", end: "16:00" }],
    }]), say("Draft ready.")]));
    const turn = await rt.chat({
      userId: USERS.tutoringManager, sessionId: "two-restrictions",
      message: "Draft the tutor rota for next week. Nora works mornings only on Tuesday while Sam Ortiz is unavailable Thursday between 2 pm and 4 pm.",
    });
    expect(turn.toolResults).toMatchObject([{
      tool: "generate_schedule", ok: true, input: {
        ...period,
        unavailability: [{ employee: "Sam Ortiz", date: "2026-11-26", start: "14:00", end: "16:00" }],
        availabilityLimits: [{ employee: "Nora", date: "2026-11-24", end: "12:00" }],
      },
    }]);
    const sent = turn.trace.find((event) => event.type === "tool_http")?.exchange.request as SolverProblem;
    expect(sent.employees.find(({ name }) => name === "Nora Haddad")).toMatchObject({
      unavailability: undefined, availabilityLimits: [{ date: "2026-11-24", end: "12:00" }],
    });
    expect(sent.employees.find(({ name }) => name === "Sam Ortiz")).toMatchObject({
      unavailability: [{ date: "2026-11-26", start: "14:00", end: "16:00" }], availabilityLimits: undefined,
    });
    expect(sent.employees.find(({ name }) => name === "Sam Lee")?.unavailability).toBeUndefined();
  });

  it("applies a shared restriction to both named staff and keeps a day off requested for someone else", async () => {
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {}]), say("Draft ready.")]));
    const turn = await rt.chat({
      userId: USERS.cafeManager, sessionId: "shared-subject",
      message: "For next week's schedule Theo and Sam can't work Thursday. I need Priya off Wednesday. Theo is on vacation Monday.",
    });
    expect(turn.toolResults).toMatchObject([{
      tool: "generate_schedule", ok: true, input: { ...period, unavailability: [
        { employee: "Theo", date: "2026-11-26" }, { employee: "Sam", date: "2026-11-26" },
        { employee: "Priya", date: "2026-11-25" }, { employee: "Theo", date: "2026-11-23" },
      ] },
    }]);
    const sent = turn.trace.find((event) => event.type === "tool_http")?.exchange.request as SolverProblem;
    expect(sent.employees.find(({ name }) => name === "Maya Chen")?.unavailability).toBeUndefined();
    expect(sent.period).toEqual({ startDate: period.weekStart, endDate: period.periodEnd });
  });

  it.each([
    ["Draft next week's rota excluding Sam on Tuesday.", "2026-11-24"],
    ["Draft next week's rota but no Sam Friday.", "2026-11-27"],
    ["I need a rota for next week. Don't put Sam on Friday.", "2026-11-27"],
  ])("honors a day-off directive without shortening the scheduling period (%s)", async (message, date) => {
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {}]), say("Draft ready.")]));
    const turn = await rt.chat({ userId: USERS.cafeManager, sessionId: "directive", message });
    expect(turn.toolResults).toMatchObject([{
      tool: "generate_schedule", ok: true, input: { ...period, unavailability: [{ employee: "Sam", date }] },
    }]);
  });

  it("distinguishes the manager's own day off from another person's availability", async () => {
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {}]), say("Draft ready.")]));
    const result = await rt.chat({
      userId: USERS.cafeManager, sessionId: "manager-self",
      message: "Create next week's rota. Theo is off Thursday. I need the day off Monday. Sam is not off Tuesday.",
    });
    expect(result.toolResults).toMatchObject([{
      tool: "generate_schedule", ok: true, input: { ...period, unavailability: [
        { employee: "Theo", date: "2026-11-26" }, { employee: "Maya Chen", date: "2026-11-23" },
      ] },
    }]);
  });

  it("uses the company-local calendar for explicit weekdays while the UTC date is already Monday", async () => {
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {}]), say("Draft ready.")]), {
      clock: () => new Date("2026-11-23T07:59:00Z"), // Sunday in Los Angeles.
    });
    const result = await rt.chat({
      userId: USERS.cafeManager, sessionId: "qualified-days",
      message: "Build the rota for the next two weeks. Sam can only work mornings next Tuesday. Theo is on parental leave next Friday.",
    });
    expect(result.toolResults).toMatchObject([{
      tool: "generate_schedule", ok: true, input: {
        weekStart: "2026-11-23", periodEnd: "2026-12-06",
        unavailability: [{ employee: "Theo", date: "2026-11-27" }],
        availabilityLimits: [{ employee: "Sam", date: "2026-11-24", end: "12:00" }],
      },
    }]);
  });

  it("grounds work restrictions the model omitted and leaves a negated leave statement clear", async () => {
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {}]), say("Draft ready.")]));
    const result = await rt.chat({
      userId: USERS.cafeManager, sessionId: "shift-exclusions",
      message: "Build next week's rota. Don’t give Sam any shifts Monday. Jordan is on leave Wednesday. Theo is not working Thursday. Priya is no longer on sick leave Tuesday.",
    });
    expect(result.toolResults).toMatchObject([{
      tool: "generate_schedule", ok: true, input: { ...period, unavailability: [
        { employee: "Sam", date: "2026-11-23" }, { employee: "Jordan", date: "2026-11-25" },
        { employee: "Theo", date: "2026-11-26" },
      ] },
    }]);
  });

  it.each([
    ["Draft next week's rota. Sam is unavailable Tuesday or Wednesday.", /which days and hours.*Sam/i],
    ["Draft next week's rota. Theo is unavailable Tuesday. Sam can't work.", /restate|which day/i],
    ["Draft next week's rota. Sam is off Friday. Sam can only work Friday 10am to 3pm.", /which hours.*use/i],
    ["Draft next week's rota. Sam can only work from 8 am to 10 am Tuesday. Sam can only work from noon to 2 pm Tuesday.", /which hours.*use/i],
    ["Draft next week's rota. Theo is off Tuesday but he can work Wednesday.", /which days and hours.*Theo/i],
    ["Draft next week's rota. Theo is out Tuesday at 3pm.", /what time.*start and end/i],
    ["Draft the rota for February 31, 2027.", /February 31.*calendar/i],
    ["Draft next week's rota. Theo is out November 31.", /restate|calendar/i],
    ["Draft next week's rota or the week after next.", /what exact start and end/i],
    ["Draft this week's rota. Sam is off next Tuesday.", /2026-11-24.*outside.*which date/is],
    ["Draft next week's rota. Sam is out this Friday.", /2026-11-20.*outside.*which date/is],
    ["Draft the rota for the week after next. Sam can only work mornings next Tuesday.", /2026-11-24.*outside.*which date/is],
    ["Draft next week's rota. Sam is off this Tuesday November 24.", /weekday and week.*2026-11-17.*2026-11-24/i],
    ["Draft the rota for the next two weeks. Sam works mornings only next week.", /which dates.*Sam.*hours/i],
  ])("stops before the solver when the user needs to clarify (%s)", async (message, question) => {
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {}]), say("Done, I saved the schedule.")]));
    const turn = await rt.chat({ userId: USERS.cafeManager, sessionId: "clarify", message });
    expect(turn.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(turn.reply).toMatch(question);
    expect(turn.trace.some(({ type }) => type === "tool_http")).toBe(false);
    expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.cafeManager))).toEqual([]);
  });

  it("approves the exact grounded dates and restrictions after the company week changes", async () => {
    let now = new Date("2026-11-23T07:59:00Z"); // Sunday night in the cafe's timezone.
    rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", {
      weekStart: "2026-11-30", unavailability: [{ employee: "Theo", weekday: "wednesday" }],
      availabilityLimits: [{ employee: "Sam", weekday: "wednesday", end: "12:00" }],
    }]), say("I saved the schedule.")]), {
      clock: () => now,
      config: { business: { ...config.business, companyPolicies: JSON.stringify({ [COMPANIES.cafe]: { requireApproval: ["generate_schedule"] } }) } },
    });
    const chat = (message: string) => rt!.chat({ userId: USERS.cafeManager, sessionId: "schedule-approval", message });
    const pending = await chat("Draft next week's rota. Theo can't work Tuesday and Sam works mornings only.");
    const grounded = {
      ...period,
      unavailability: [{ employee: "Theo", date: "2026-11-24" }], availabilityLimits: [{ employee: "Sam", end: "12:00" }],
    };
    expect(pending.toolResults[0]).toMatchObject({ status: "awaiting_approval", input: grounded });
    const token = /APPROVE ([a-f\d]{32})/i.exec(pending.reply)?.[1];
    expect(token).toBeDefined();
    const cafe = await svcCtx(rt, USERS.cafeManager);
    expect(await rt.services.scheduling.listDrafts(cafe)).toEqual([]);

    now = new Date("2026-11-23T08:02:00Z");
    const decided = await chat(`APPROVE ${token}`);
    expect(decided.toolResults[0]).toMatchObject({ ok: true, input: grounded });
    expect(await rt.services.scheduling.listDrafts(cafe)).toMatchObject([{
      result: { ...period, notes: ["Theo Martins unavailable on 2026-11-24 (all day).", "Sam Okafor can work 00:00–12:00 during this period."] },
    }]);
  });
});

describe("saved staffing drafts", () => {
  it("reads the latest draft for the signed-in company from two differently worded requests", async () => {
    const llm = new MockLLMClient([]);
    rt = testRuntime(llm);
    const retail = await svcCtx(rt, USERS.retailManager);
    await rt.services.scheduling.generateSchedule(retail, period);
    await rt.services.scheduling.generateSchedule(retail, { weekStart: "2026-11-30" });
    await rt.services.scheduling.generateSchedule(await svcCtx(rt, USERS.cafeManager), period);
    const requests = [
      [USERS.retailManager, "Could you pull up our most recent staffing draft?"],
      [USERS.retailEmployee, "Who's assigned on our current staff schedule?"],
    ];
    for (const [userId, message] of requests) {
      const turn = await rt.chat({ userId, sessionId: "read-draft", message });
      expect(turn.toolResults).toMatchObject([{
        tool: "get_schedule", ok: true, input: {}, output: { id: 2, companyId: COMPANIES.retail, weekStart: "2026-11-30" },
      }]);
      expect(turn.reply).toMatch(/Draft #2.*Alex Kim/is);
      expect(turn.reply).not.toContain("Theo Martins");
    }
    expect(llm.callCount).toBe(0);
  });

  it("answers an empty latest-draft lookup without making up staffing or calling the model", async () => {
    const llm = new MockLLMClient([]);
    rt = testRuntime(llm);
    const turn = await rt.chat({ userId: USERS.cafeManager, sessionId: "empty", message: "Can I see the latest draft schedule, please?" });
    expect(turn.toolResults).toMatchObject([{ tool: "get_schedule", ok: false, errorType: "not_found" }]);
    expect(turn.reply).toMatch(/no schedule draft is saved/i);
    expect(llm.callCount).toBe(0);
  });

  it("leaves mixed requests and denied reads out of the saved-draft shortcut", async () => {
    const llm = new MockLLMClient([say("Manager review is needed."), say("I can help with both requests.")]);
    rt = testRuntime(llm, { config: { business: {
      ...config.business,
      companyPolicies: JSON.stringify({ [COMPANIES.cafe]: { deniedTools: ["get_schedule"] } }),
    } } });
    const denied = await rt.chat({ userId: USERS.cafeEmployee, sessionId: "denied", message: "Show me the latest schedule draft" });
    expect(denied.toolResults).toEqual([]);
    expect(llm.requests[0].tools?.map(({ name }) => name)).not.toContain("get_schedule");

    const mixed = await rt.chat({
      userId: USERS.retailManager, sessionId: "mixed", message: "Show me our latest schedule draft and find the onboarding instructions.",
    });
    expect(mixed.trace.some(({ type }) => type === "pre_route")).toBe(false);
    expect(llm.requests[1].messages.at(-1)?.content).toContain("onboarding instructions");
  });
});

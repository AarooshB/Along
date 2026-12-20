/**
 * Category B: tool selection (harness side).
 * With a mocked model these tests verify that, for a given model decision, the
 * harness offers the right tools, validates arguments, executes against the
 * right company and reports results. Whether the REAL model makes the right
 * decision is measured by the benchmark (scripts/benchmark.ts).
 */
import { describe, expect, it } from "vitest";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, lastTool, NEXT_MONDAY, testRuntime, USERS } from "./helpers";

describe("B tools offered to the model depend on the identity's role", () => {
  it("the unranked mode still excludes tools unavailable to the actor", async () => {
    const llm = new MockLLMClient([say("hi"), say("hi")]);
    const rt = testRuntime(llm, { config: { dynamicToolSelection: false } });
    await rt.chat({ userId: USERS.cafeManager, sessionId: "m", message: "hi" });
    await rt.chat({ userId: USERS.cafeEmployee, sessionId: "e", message: "hi" });
    expect(llm.requests[0].tools?.map((t) => t.name).sort()).toEqual(
      ["create_ticket", "generate_schedule", "get_company_profile", "get_schedule", "list_tickets", "message_person", "schedule_from_messages", "schedule_from_staff_texts", "search_memory", "update_company_profile", "update_ticket", "validate_schedule"],
    );
    expect(llm.requests[1].tools?.map((t) => t.name).sort()).toEqual(
      ["create_ticket", "get_company_profile", "get_schedule", "list_tickets", "message_person", "search_memory", "update_ticket"],
    );
  });

  it("keeps unrelated tools out of acknowledgements and schedule questions", async () => {
    const llm = new MockLLMClient([say("Hi"), say("I can check the schedule")]);
    const rt = testRuntime(llm);
    await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Hey!" });
    await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Who is working the weekend shift?" });
    expect(llm.requests[0].tools).toEqual([]);
    expect(llm.requests[1].tools?.map((t) => t.name)).toContain("get_schedule");
    expect(llm.requests[1].tools?.map((t) => t.name)).not.toContain("create_ticket");
  });
});

describe("B selected tools execute with validated arguments", () => {
  it("get_company_profile", async () => {
    const rt = testRuntime(new MockLLMClient([callTools(["get_company_profile", {}]), say("ok")]));
    const r = await rt.chat({ userId: USERS.tutoringEmployee, sessionId: "s", message: "What's the cancellation policy?" });
    expect(r.toolResults).toMatchObject([{ tool: "get_company_profile", ok: true, resultKind: "company_profile", input: {} }]);
  });

  it("generate_schedule", async () => {
    const rt = testRuntime(new MockLLMClient([callTools(["generate_schedule", { weekStart: NEXT_MONDAY }]), say("ok")]));
    const r = await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "Make next week's schedule" });
    expect(r.toolResults[0]).toMatchObject({ tool: "generate_schedule", ok: true, input: { weekStart: NEXT_MONDAY } });
    expect(r.toolResults[0].output).toMatchObject({ status: "feasible", companyId: COMPANIES.retail, draftId: 1 });
  });

  it("create_ticket", async () => {
    const rt = testRuntime(
      new MockLLMClient([callTools(["create_ticket", { title: "Restock candles", assignee: "Omar" }]), say("ok")]),
    );
    const r = await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "Have Omar restock the candles" });
    expect(r.toolResults[0]).toMatchObject({ tool: "create_ticket", ok: true });
    expect(r.toolResults[0].output).toMatchObject({ ticket: { assignee: "Omar Farouk", assigneeEmployeeId: "ret-5" } });
  });

  it("list_tickets", async () => {
    const rt = testRuntime(new MockLLMClient([callTools(["list_tickets", { status: "open" }]), say("ok")]));
    const r = await rt.chat({ userId: USERS.cafeEmployee, sessionId: "s", message: "What tasks are open?" });
    expect(r.toolResults[0]).toMatchObject({ tool: "list_tickets", ok: true, output: { count: 0 } });
  });

  it("requests that need no tool run no tools and change nothing", async () => {
    const llm = new MockLLMClient([say("You're welcome!")]);
    const rt = testRuntime(llm);
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Thanks!" });
    expect(r.toolResults).toEqual([]);
    expect(r.iterations).toBe(1);
    expect(await rt.services.tickets.listTickets(rt.serviceContext(await rt.resolveActor(USERS.cafeManager)))).toEqual([]);
  });

  it("multiple tools in one turn run in order and all results reach the model", async () => {
    const llm = new MockLLMClient([
      callTools(["get_company_profile", {}], ["list_tickets", {}]),
      callTools(["create_ticket", { title: "Check fridge temperatures", assignee: "Lena" }]),
      say("done"),
    ]);
    const rt = testRuntime(llm);
    const r = await rt.chat({
      userId: USERS.cafeManager,
      sessionId: "s",
      message: "Check our food safety rules and open tasks, then ask Lena to check fridge temperatures",
    });
    expect(r.toolResults.map((t) => `${t.tool}:${t.ok}`)).toEqual([
      "get_company_profile:true",
      "list_tickets:true",
      "create_ticket:true",
    ]);
    expect(llm.requests[1].messages.filter((m) => m.role === "tool")).toHaveLength(2);
  });
});

describe("B ambiguous requests and invalid arguments", () => {
  it("an ambiguous person ('Sam' at the tutoring center) is rejected so the model must ask", async () => {
    const llm = new MockLLMClient([
      callTools(["create_ticket", { title: "Grade practice tests", assignee: "Sam" }]),
      (req) => {
        expect(lastTool(req).content).toMatch(/Sam Lee.*Sam Ortiz/);
        return say("Which Sam: Sam Lee or Sam Ortiz?");
      },
    ]);
    const rt = testRuntime(llm);
    const r = await rt.chat({ userId: USERS.tutoringManager, sessionId: "s", message: "Have Sam grade the practice tests" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(await rt.services.tickets.listTickets(rt.serviceContext(await rt.resolveActor(USERS.tutoringManager)))).toEqual([]);
  });

  it("invalid argument formats come back as field-level validation errors", async () => {
    const rt = testRuntime(
      new MockLLMClient([
        callTools(["create_ticket", { title: "Order lids", assignee: "Maya", dueDate: "Friday" }]),
        callTools(["create_ticket", { title: "Order lids", assignee: "Maya", dueDate: "2026-11-20" }]),
        say("Created."),
      ]),
    );
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Maya should order lids by Friday" });
    const err = r.trace.find((e) => e.type === "tool_error");
    expect(err).toMatchObject({ errorType: "validation_error", issues: [{ path: "dueDate" }] });
    expect(r.toolResults.map((t) => t.ok)).toEqual([false, true]);
  });

  it("model-invented roster data is rejected (strict schedule schema)", async () => {
    const rt = testRuntime(
      new MockLLMClient([
        callTools(["generate_schedule", { weekStart: NEXT_MONDAY, employees: [{ id: "x", name: "Ghost", maxHours: 40, availability: [] }] }]),
        say("ok"),
      ]),
    );
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Schedule next week" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(r.toolResults[0].error).toMatch(/employees/);
  });
});

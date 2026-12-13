/**
 * Category E: multi-step tool usage. The model's decisions are scripted (and
 * some steps assert on what the model was shown); the tools, data and checks are real.
 */
import { describe, expect, it } from "vitest";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { lastTool, NEXT_MONDAY, svcCtx, systemPrompt, testRuntime, TOMORROW, USERS } from "./helpers";

describe("E1 opening time tomorrow + task for Alex an hour before", () => {
  it("reads hours from storage, resolves Alex, saves the ticket and confirms the saved result", async () => {
    const llm = new MockLLMClient([
      (req) => {
        // Step 1-2: tomorrow's date and hours come from the stored profile, in the company timezone.
        expect(systemPrompt(req)).toContain(`Tomorrow = Thursday ${TOMORROW} (hours: 10:00-19:00)`);
        return callTools(["get_company_profile", {}]);
      },
      (req) => {
        expect(lastTool(req).content).toContain("Thu 10:00-19:00");
        // Step 3-4: model computes 09:00 and creates the ticket for "Alex".
        return callTools([
          "create_ticket",
          { title: "Prepare the store before opening", assignee: "Alex", dueDate: TOMORROW, dueTime: "09:00" },
        ]);
      },
      (req) => {
        // Step 5: confirm from the actual saved record.
        const saved = JSON.parse(lastTool(req).content);
        expect(saved).toMatchObject({ saved: true, ticket: { assignee: "Alex Kim", dueTime: "09:00" } });
        return say(`We open at 10:00 tomorrow. Ticket #${saved.ticket.id} created for ${saved.ticket.assignee}, due ${TOMORROW} 09:00.`);
      },
    ]);
    const rt = testRuntime(llm);
    const r = await rt.chat({
      userId: USERS.retailManager,
      sessionId: "s",
      message: "What's our opening time tomorrow? Create a task for Alex to prepare the store an hour beforehand.",
    });
    expect(r.toolResults.map((t) => `${t.tool}:${t.ok}`)).toEqual(["get_company_profile:true", "create_ticket:true"]);
    const tickets = await rt.services.tickets.listTickets(await svcCtx(rt, USERS.retailManager));
    expect(tickets).toMatchObject([
      { assignee: "Alex Kim", assigneeEmployeeId: "ret-3", dueDate: TOMORROW, dueTime: "09:00", companyId: "maple-main-goods" },
    ]);
    expect(r.reply).toContain("Ticket #1");
    expect(r.trace.some((e) => e.type === "reply_guard")).toBe(false);
  });
});

describe("E2 generate next week's schedule and report unfilled shifts", () => {
  it("passes absences to the solver and reports the solver's diagnostics, not invented ones", async () => {
    const llm = new MockLLMClient([
      callTools([
        "generate_schedule",
        {
          weekStart: NEXT_MONDAY,
          unavailability: [
            { employee: "Jordan", date: "2026-11-28" },
            { employee: "Theo", date: "2026-11-28" },
          ],
        },
      ]),
      (req) => {
        const summary = JSON.parse(lastTool(req).content);
        expect(summary).toMatchObject({ status: "infeasible", savedAsDraft: true, draftStatus: "incomplete", unfilledShiftCount: 2 });
        expect(summary.unfilledShifts[0]).toMatch(/2026-11-28 Weekend morning.*missing 1 Shift Manager/);
        return say(
          "I couldn't fully staff next week: Saturday's weekend morning and weekend evening shifts have no shift manager. Nothing was saved as a draft.",
        );
      },
    ]);
    const rt = testRuntime(llm);
    const r = await rt.chat({
      userId: USERS.cafeManager,
      sessionId: "s",
      message: "Jordan and Theo are out Saturday. Generate next week's schedule and tell me which shifts couldn't be filled.",
    });
    expect(r.toolResults[0]).toMatchObject({ tool: "generate_schedule", ok: true });
    expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.cafeManager))).toHaveLength(1);
    expect(r.reply).toMatch(/incomplete draft/i);
    expect(r.reply).toContain("Draft #1");
  });

  it("when the scheduling inputs are missing, the tool says so and the agent asks instead of inventing", async () => {
    const llm = new MockLLMClient([
      callTools(["generate_schedule", {}]),
      (req) => {
        expect(JSON.parse(lastTool(req).content)).toMatchObject({ error: "not_found" });
        return say("I need your staff list and standard shifts before I can build a schedule. Who works for you?");
      },
    ]);
    const rt = testRuntime(llm);
    const { manager } = await rt.createOnboardingCompany({ businessName: "Fresh Start Bakery", timezone: "America/Denver" });
    const r = await rt.chat({ userId: manager.userId, sessionId: "s", message: "Generate next week's schedule" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "not_found" });
    expect(r.trace.some((e) => e.type === "reply_guard")).toBe(false);
  });
});

describe("E3 list then update", () => {
  it("finds the ticket number with list_tickets, then marks it done", async () => {
    const rt = testRuntime(
      new MockLLMClient([
        callTools(["list_tickets", { status: "open" }]),
        (req) => {
          const { tickets } = JSON.parse(lastTool(req).content);
          const t = tickets.find((x: { title: string }) => /inventory/i.test(x.title));
          return callTools(["update_ticket", { ticketId: t.id, status: "done" }]);
        },
        say("Marked the inventory count as done."),
      ]),
    );
    const ctx = await svcCtx(rt, USERS.cafeManager);
    await rt.services.tickets.createTicket(ctx, { title: "Wipe menu boards", assignee: "Lena Novak" });
    await rt.services.tickets.createTicket(ctx, { title: "Inventory count", assignee: "Maya Chen" });
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Mark the inventory ticket as done" });
    expect(r.toolResults.map((t) => t.tool)).toEqual(["list_tickets", "update_ticket"]);
    const all = await rt.services.tickets.listTickets(ctx);
    expect(all.find((t) => t.title === "Inventory count")?.status).toBe("done");
    expect(all.find((t) => t.title === "Wipe menu boards")?.status).toBe("open");
  });
});

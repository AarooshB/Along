import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolExecutionResult } from "../src/harness/types";
import { SchedulingApi, type SolverProblem } from "../src/adapters/scheduling";
import { createApp } from "../src/app";
import type { ScheduleResult, SchedulePlan } from "../src/contracts";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, NEXT_MONDAY, USERS, svcCtx, testConfig, testRuntime, toolCtx } from "./helpers";

const period = { weekStart: NEXT_MONDAY, periodEnd: "2026-11-29" };

describe("CP-SAT Action adapter", () => {
  it.each([
    {
      message: "Generate a draft covering November 23 through December 6, inclusive.",
      modelDates: { ...period },
      expected: { weekStart: NEXT_MONDAY, periodEnd: "2026-12-06" },
    },
    {
      message: "Make a schedule from December 28 through January 3, 2027.",
      modelDates: {},
      expected: { weekStart: "2026-12-28", periodEnd: "2027-01-03" },
    },
    {
      message: "Nora is off November 25 through November 26. Draft the schedule for November 23 through December 6.",
      modelDates: { ...period },
      expected: { weekStart: NEXT_MONDAY, periodEnd: "2026-12-06" },
    },
  ])("saves only the requested range for $message", async ({ message, modelDates, expected }) => {
    const rt = testRuntime(new MockLLMClient([
      callTools(["generate_schedule", modelDates]),
      callTools(["generate_schedule", expected]),
      say("Schedule ready."),
    ]));
    try {
      const result = await rt.chat({ userId: USERS.tutoringManager, sessionId: "explicit-range", message });
      expect(result.toolResults).toMatchObject([
        { ok: false, errorType: "validation_error" },
        { ok: true, output: { ...expected, draftId: 1 } },
      ]);
      const ctx = await svcCtx(rt, USERS.tutoringManager);
      expect(await rt.services.scheduling.listDrafts(ctx)).toMatchObject([{ id: 1, result: expected }]);
    } finally {
      rt.db.close();
    }
  });

  it.each(["is off from", "can't work from"])("keeps a multi-day absence within the requested week's draft (%s)", async (phrasing) => {
    const absences = [{ date: "2026-11-25" }, { date: "2026-11-26" }];
    const rt = testRuntime(new MockLLMClient([
      callTools(["generate_schedule", {
        ...period,
        unavailability: absences.map((absence) => ({ ...absence, employee: "Nora" })),
      }]),
      say("Schedule ready."),
    ]));
    try {
      const result = await rt.chat({
        userId: USERS.tutoringManager,
        sessionId: "absence-range",
        message: `Draft next week's schedule, but Nora ${phrasing} November 25 through November 26.`,
      });
      expect(result.toolResults[0]).toMatchObject({ ok: true, output: { ...period, draftId: 1 } });
      const exchange = result.trace.find((event) => event.type === "tool_http")?.exchange;
      const sent = exchange?.request as SolverProblem;
      expect(sent.employees.find((employee) => employee.name === "Nora Haddad")?.unavailability)
        .toEqual(absences);
    } finally {
      rt.db.close();
    }
  });

  it("uses canonical roster and resolves a named weekday from scheduling intent", async () => {
    const llm = new MockLLMClient([
      (request) => {
        expect(request.tools?.map((tool) => tool.name)).toContain("generate_schedule");
        return callTools(["generate_schedule", {
          companyId: COMPANIES.retail, weekStart: NEXT_MONDAY,
          availabilityLimits: [{ employee: "Sam", weekday: "saturday", end: "12:00" }],
        }]);
      },
      say("Everyone can work every shift!"),
    ]);
    const rt = testRuntime(llm);
    try {
      const r = await rt.chat({
        userId: USERS.cafeManager, sessionId: "planner", message: "Make next week's schedule. Sam can only work mornings on Saturday.",
      });
      expect(r.toolResults[0]).toMatchObject({ ok: true, output: { companyId: COMPANIES.cafe, draftId: 1 } });
      const http = r.trace.find((event) => event.type === "tool_http");
      expect(http?.exchange).toMatchObject({ path: "/v1/schedules/generate", status: 200, request: { companyId: COMPANIES.cafe } });
      const sent = http?.exchange.request as SolverProblem;
      expect(sent.employees.find((employee) => employee.name === "Sam Okafor")?.availabilityLimits).toEqual([
        { date: "2026-11-28", end: "12:00" },
      ]);
      expect(sent.employees.map((employee) => employee.name)).not.toContain("Alex Kim");
      expect(r.reply).toContain("Draft #1");
      expect(r.reply).not.toContain("Everyone can work every shift");
      const result = r.toolResults[0].output as ScheduleResult;
      expect(result.assignments.find((a) => a.shiftId.includes("11-28-weekend-evening"))?.employeeNames).not.toContain("Sam Okafor");
    } finally {
      rt.db.close();
    }
  });

  it("keeps a clear all-week morning limit separate from another employee's absence", async () => {
    const llm = new MockLLMClient([callTools(["generate_schedule", {
      weekStart: NEXT_MONDAY,
      unavailability: [{ employee: "Theo", weekday: "tuesday" }, { employee: "Sam", weekday: "tuesday" }],
      availabilityLimits: [{ employee: "Sam", weekday: "saturday", start: "06:30", end: "12:00" }],
    }]), say("Generated.")]);
    const rt = testRuntime(llm);
    try {
      const turn = await rt.chat({
        userId: USERS.cafeManager, sessionId: "morning",
        message: "Generate next week's schedule. Theo can't work Tuesday, and Sam can only work mornings.",
      });
      const call = turn.trace.find((e) => e.type === "tool_http");
      const request = call?.exchange.request as SolverProblem;
      expect(request.employees.find((employee) => employee.name === "Sam Okafor")).toMatchObject({
        unavailability: undefined, availabilityLimits: [{ end: "12:00" }],
      });
      expect(request.employees.find((employee) => employee.name === "Theo Martins")?.unavailability).toEqual([
        { date: "2026-11-24" },
      ]);
      expect(turn.toolResults[0]).toMatchObject({ output: { draftStatus: "incomplete", draftId: 1 } });
    } finally {
      rt.db.close();
    }
  });

  it("validates an incomplete saved draft and scopes all draft operations to the actor", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const cafe = await svcCtx(rt, USERS.cafeManager);
      const retail = await svcCtx(rt, USERS.retailManager);
      const draft = await rt.services.scheduling.generateSchedule(cafe, {
        ...period, unavailability: [{ employee: "Theo", weekday: "saturday" }, { employee: "Jordan", weekday: "saturday" }],
      });
      expect(draft).toMatchObject({ draftId: 1, status: "infeasible", draftStatus: "incomplete" });
      expect(await rt.services.scheduling.getDraft(retail, 1)).toBeNull();
      await expect(rt.services.scheduling.validateDraft(retail, 1)).rejects.toMatchObject({ code: "not_found" });
      const validated = await rt.services.scheduling.validateDraft(cafe, 1);
      expect(validated.validation).toEqual(draft.validation);
      expect(validated.validation.unfilledRequirements.filter((item) => item.shiftId.includes("2026-11-28"))).toHaveLength(2);
    } finally {
      rt.db.close();
    }
  });

  it("checks the saved input snapshot even after the stored profile changes", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const ctx = await svcCtx(rt, USERS.retailManager);
      const initial = await rt.services.scheduling.generateSchedule(ctx, period);
      await rt.services.companyProfile.updateCompanyProfile(ctx, { timezone: "Pacific/Honolulu" });
      const checked = await rt.services.scheduling.validateDraft(ctx, initial.draftId);
      expect(checked.validation).toEqual(initial.validation);
      expect((await rt.services.scheduling.getDraft(ctx))?.result.timezone).toBe("America/New_York");
    } finally {
      rt.db.close();
    }
  });

  it("rejects unsupported roster data and invalid coverage before calling the solver", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const agent = await toolCtx(rt, USERS.cafeManager, { source: "agent" });
      expect(await rt.registry.execute("generate_schedule", { employees: [] }, agent)).toMatchObject({
        ok: false, errorType: "validation_error",
      });
      const direct = await toolCtx(rt, USERS.cafeManager);
      const bad = await rt.registry.execute("generate_schedule", {
        ...period, coverageOverrides: [{ shiftId: "other-company-shift", requiredEmployees: 5 }],
      }, direct);
      expect(bad).toMatchObject({ ok: false, errorType: "validation_error" });
      expect(bad.httpTrace).toBeUndefined();
    } finally {
      rt.db.close();
    }
  });

  it("does not repeat a model claim of success when the API is down", async () => {
    const llm = new MockLLMClient([callTools(["generate_schedule", {}]), say("Done! The schedule was saved.")]);
    const rt = testRuntime(llm, { config: { scheduling: { baseUrl: "http://127.0.0.1:1", timeoutMs: 250, apiKey: undefined } } });
    try {
      const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "failure", message: "Generate next week's schedule." });
      expect(r.reply).toMatch(/request failed/i);
      expect(r.reply).not.toContain("schedule was saved");
      expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "execution_error" });
      expect(r.trace).toContainEqual(expect.objectContaining({ type: "tool_http", exchange: expect.objectContaining({ error: expect.any(String) }) }));
      expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.cafeManager))).toEqual([]);
    } finally {
      rt.db.close();
    }
  });

  it("rejects a different tenant's response without exposing it to the trace", async () => {
    const settings = testConfig().scheduling;
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const ctx = await svcCtx(rt, USERS.cafeManager);
      const events: unknown[] = [];
      ctx.traceHttp = (event) => events.push(event);
      const plan = await rt.services.scheduling.getInputs(ctx, period);
      const p: SolverProblem = {
        companyId: ctx.companyId, timezone: plan.timezone, period: { startDate: plan.weekStart, endDate: plan.periodEnd },
        operatingHours: [], employees: [], shifts: [],
      };
      const api = new SchedulingApi({ ...settings, fetchImpl: async () => Response.json({
        companyId: COMPANIES.retail, period: p.period, validation: {
          valid: true, complete: false, constraintViolations: [], unfilledRequirements: [],
          totalScheduledMinutes: 0, minutesByEmployee: [],
        },
      }) });
      await expect(api.validate(ctx, p, [])).rejects.toMatchObject({ code: "unavailable" });
      expect(JSON.stringify(events)).not.toContain(COMPANIES.retail);
    } finally {
      rt.db.close();
    }
  });

  it("deduplicates racing requests, rejects key reuse with differing input, and persists across reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "along-drafts-"));
    const dbPath = join(dir, "drafts.db");
    const first = testRuntime(new MockLLMClient([]), { config: { dbPath } });
    const second = testRuntime(new MockLLMClient([]), { config: { dbPath } });
    try {
      const ctx = { ...await svcCtx(first, USERS.cafeManager), idempotencyKey: "submit-123" };
      const [a, b] = await Promise.all([
        first.services.scheduling.generateSchedule(ctx, period),
        second.services.scheduling.generateSchedule(ctx, period),
      ]);
      expect(a).toEqual(b);
      expect(a.draftId).toBe(1);
      await expect(second.services.scheduling.generateSchedule(ctx, { ...period, periodEnd: NEXT_MONDAY }))
        .rejects.toMatchObject({ code: "conflict" });
      const other = { ...await svcCtx(second, USERS.retailManager), idempotencyKey: "submit-123" };
      expect((await second.services.scheduling.generateSchedule(other, period)).draftId).toBe(2);
      first.db.close();
      second.db.close();
      const reopen = testRuntime(new MockLLMClient([]), { config: { dbPath } });
      try {
        expect((await reopen.services.scheduling.listDrafts(ctx)).map((draft) => draft.id)).toEqual([1]);
        expect((await reopen.services.scheduling.getDraft(other, 1))).toBeNull();
      } finally {
        reopen.db.close();
      }
    } finally {
      if (first.db.open) first.db.close();
      if (second.db.open) second.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists an old draft after the storage migration", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const ctx = await svcCtx(rt, USERS.cafeManager);
      const loaded = await rt.services.scheduling.generateSchedule(ctx, { ...period, saveDraft: false });
      const { validation: _validation, draftStatus: _draftStatus, periodEnd: _periodEnd, ...old } = loaded;
      rt.db.prepare(`INSERT INTO schedule_drafts
        (company_id, status, week_start, created_at, request_json, result_json)
        VALUES (?, 'draft', ?, ?, '{}', ?)`).run(ctx.companyId, NEXT_MONDAY, new Date().toISOString(), JSON.stringify(old));
      expect(await rt.services.scheduling.getDraft(ctx, 1)).toMatchObject({ id: 1, result: { feasible: true } });
      await expect(rt.services.scheduling.validateDraft(ctx, 1)).rejects.toMatchObject({ code: "invalid_input" });
    } finally {
      rt.db.close();
    }
  });

  it("serves direct JSON generation, overrides, validation and request replay without Ollama", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const server = createApp(rt).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { "content-type": "application/json", "x-user-id": USERS.retailManager };
      const planResponse = await fetch(`${base}/api/schedules/inputs?weekStart=${NEXT_MONDAY}`, { headers });
      expect(planResponse.status).toBe(200);
      const plan = await planResponse.json() as SchedulePlan;
      const shiftId = plan.shifts[0].id;
      const original = {
        ...period, coverageOverrides: [{ shiftId, requiredEmployees: 10 }],
      };
      const call = (name: string, args: unknown, idempotencyKey?: string) => fetch(`${base}/api/tools/${name}`, {
        method: "POST", headers: { ...headers, ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
        body: JSON.stringify(args),
      });
      const response = await call("generate_schedule", original, "planner-key");
      expect(response.status).toBe(200);
      const result = await response.json() as ToolExecutionResult;
      expect(result).toMatchObject({
        ok: true, output: { companyId: COMPANIES.retail, status: "infeasible", draftId: 1 },
        httpTrace: [{ status: 200, path: "/v1/schedules/generate" }],
      });
      if (!result.ok) throw new Error(result.message);
      expect(await (await call("generate_schedule", original, "planner-key")).json()).toMatchObject({ output: result.output });
      expect((await call("generate_schedule", period, "planner-key")).status).toBe(409);
      expect(await (await call("validate_schedule", { scheduleId: 1 })).json()).toMatchObject({
        ok: true, output: { validation: { valid: true, complete: false } },
      });
    } finally {
      server.close();
      rt.db.close();
    }
  });
});

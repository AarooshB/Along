/**
 * Category C: scheduling. The scheduler is deterministic; the model only picks
 * the week and passes absences. Constraint checks use an independent checker.
 */
import { describe, expect, it } from "vitest";
import type { Employee, Shift } from "../src/contracts";
import { buildWeekShifts } from "../src/local/seeds";
import { solveSchedule } from "../src/local/scheduler/solver";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, findViolations, NEXT_MONDAY, seedOf, svcCtx, testRuntime, toolCtx, USERS } from "./helpers";

const MON = NEXT_MONDAY;
const person = (id: string, role: string, maxHours = 40, qualifiedRoles?: string[]): Employee => ({
  id,
  name: id,
  role,
  ...(qualifiedRoles ? { qualifiedRoles } : {}),
  maxHours,
  availability: [{ day: "monday", start: "06:00", end: "20:00" }],
});
const shift = (id: string, start: string, end: string, required: number, roles?: Shift["requiredRoles"]): Shift => ({
  id,
  date: MON,
  start,
  end,
  requiredEmployees: required,
  ...(roles ? { requiredRoles: roles } : {}),
});

describe("C valid weekly schedules", () => {
  it("every seeded company gets a feasible, constraint-respecting draft through the tool", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    for (const userId of [USERS.tutoringManager, USERS.cafeManager, USERS.retailManager]) {
      const r = await rt.registry.execute("generate_schedule", { weekStart: MON }, await toolCtx(rt, userId));
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const out = r.output as { status: string; draftId: number; companyId: string };
      expect(out.status).toBe("feasible");
      expect(out.draftId).toBeGreaterThan(0);
      const seed = seedOf(out.companyId);
      expect(findViolations(seed.employees, buildWeekShifts(seed.shiftTemplates, MON), r.output as never)).toEqual([]);
    }
  });

  it("is deterministic for identical input", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const ctx = await svcCtx(rt, USERS.tutoringManager);
    const a = await rt.services.scheduling.generateSchedule(ctx, { weekStart: MON, saveDraft: false });
    const b = await rt.services.scheduling.generateSchedule(ctx, { weekStart: MON, saveDraft: false });
    expect(a.assignments).toEqual(b.assignments);
  });
});

describe("C required job roles", () => {
  it("fills a role position only with a qualified person", () => {
    const r = solveSchedule({
      employees: [person("barista1", "Barista"), person("barista2", "Barista"), person("mgr", "Shift Manager")],
      shifts: [shift("am", "06:00", "12:00", 2, [{ role: "Shift Manager", count: 1 }])],
    });
    expect(r.status).toBe("feasible");
    expect(r.assignments[0].employeeIds).toContain("mgr");
  });

  it("counts qualifiedRoles as well as the primary role", () => {
    const r = solveSchedule({
      employees: [person("b", "Barista", 40, ["Shift Manager"]), person("c", "Barista")],
      shifts: [shift("am", "06:00", "12:00", 2, [{ role: "shift manager", count: 1 }])],
    });
    expect(r.status).toBe("feasible");
  });

  it("reports the missing role when nobody qualified is available", () => {
    const employees = [person("b1", "Barista"), person("b2", "Barista")];
    const shifts = [shift("am", "06:00", "12:00", 2, [{ role: "Shift Manager", count: 1 }])];
    const r = solveSchedule({ employees, shifts });
    expect(r.status).toBe("infeasible");
    expect(r.unfilledShifts[0]).toMatchObject({
      shiftId: "am",
      required: 2,
      assigned: 1,
      missingRoles: [{ role: "Shift Manager", required: 1, assigned: 0 }],
    });
    expect(r.unfilledShifts[0].reason).toMatch(/Needs 1 Shift Manager, but only 0 qualified/);
    expect(findViolations(employees, shifts, r)).toEqual([]);
  });

  it("never puts the same person in two role positions of one shift", () => {
    const employees = [person("x", "Barista", 40, ["Shift Manager"])];
    const r = solveSchedule({
      employees,
      shifts: [shift("am", "06:00", "12:00", 2, [{ role: "Shift Manager", count: 1 }, { role: "Barista", count: 1 }])],
    });
    expect(r.status).toBe("infeasible");
    expect(r.assignments[0].employeeIds).toEqual(["x"]);
  });

  it("rejects role requirements larger than the shift", () => {
    expect(() =>
      solveSchedule({ employees: [], shifts: [shift("a", "06:00", "12:00", 1, [{ role: "X", count: 2 }])] }),
    ).toThrow(/role positions/);
  });
});

describe("C unavailability, max hours and insufficient staffing", () => {
  it("respects one-off unavailability by name", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const ctx = await svcCtx(rt, USERS.cafeManager);
    const r = await rt.services.scheduling.generateSchedule(ctx, {
      weekStart: MON,
      unavailability: [{ employee: "Maya", date: MON }],
      saveDraft: false,
    });
    const monday = r.assignments.filter((a) => a.date === MON);
    expect(monday.flatMap((a) => a.employeeNames)).not.toContain("Maya Chen");
    expect(r.notes).toEqual([`Maya Chen unavailable on ${MON} (all day).`]);
  });

  it("returns an infeasible result with the unfilled shifts when key staff are out (saved as an incomplete draft)", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const ctx = await svcCtx(rt, USERS.cafeManager);
    // Jordan and Theo are the only shift managers available on weekends.
    const r = await rt.services.scheduling.generateSchedule(ctx, {
      weekStart: MON,
      unavailability: [
        { employee: "Jordan", date: "2026-11-28" },
        { employee: "Theo", date: "2026-11-28" },
      ],
    });
    expect(r).toMatchObject({ status: "infeasible", draftStatus: "incomplete", draftId: 1 });
    expect(r.unfilledShifts.map((u) => u.shiftId)).toEqual(["2026-11-28-weekend-morning", "2026-11-28-weekend-evening"]);
    expect(r.unfilledShifts[0].missingRoles).toEqual([{ role: "Shift Manager", required: 1, assigned: 0 }]);
    expect(await rt.services.scheduling.listDrafts(ctx)).toHaveLength(1);
  });

  it("never exceeds max weekly hours, even when that leaves shifts unfilled", () => {
    const r = solveSchedule({
      employees: [{ ...person("a", "Barista", 8) }],
      shifts: [shift("am", "06:00", "12:00", 1), shift("pm", "12:00", "18:00", 1)],
    });
    expect(r.hoursByEmployee[0].hours).toBeLessThanOrEqual(8);
    expect(r.unfilledShifts).toHaveLength(1);
  });

  it("rejects unknown or ambiguous names and dates outside the week", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const t = await toolCtx(rt, USERS.tutoringManager);
    const ambiguous = await rt.registry.execute("generate_schedule", { unavailability: [{ employee: "Sam", date: MON }] }, t);
    expect(ambiguous).toMatchObject({ ok: false, errorType: "validation_error" });
    const unknown = await rt.registry.execute("generate_schedule", { unavailability: [{ employee: "Zed", date: MON }] }, t);
    expect(unknown.ok || unknown.message).toMatch(/No employee named "Zed"/);
    const outside = await rt.registry.execute(
      "generate_schedule",
      { weekStart: MON, unavailability: [{ employee: "Ivy", date: "2026-12-10" }] },
      t,
    );
    expect(outside.ok || outside.message).toMatch(/outside the scheduled week/);
  });
});

describe("C unauthorized schedule generation", () => {
  it("employees cannot generate schedules directly", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute("generate_schedule", {}, await toolCtx(rt, USERS.cafeEmployee));
    expect(r).toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.cafeManager))).toHaveLength(0);
  });

  it("an employee's model calling generate_schedule anyway is denied and nothing is saved", async () => {
    const rt = testRuntime(
      new MockLLMClient([callTools(["generate_schedule", {}]), say("Only a manager can generate schedules.")]),
    );
    const r = await rt.chat({ userId: USERS.retailEmployee, sessionId: "s", message: "Generate next week's schedule" });
    expect(r.trace.find((e) => e.type === "tool_error")).toMatchObject({ errorType: "permission_denied" });
    expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.retailManager))).toHaveLength(0);
  });

  it("drafts are saved per company", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    await rt.registry.execute("generate_schedule", {}, await toolCtx(rt, USERS.cafeManager));
    expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.cafeManager))).toHaveLength(1);
    expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.tutoringManager))).toHaveLength(0);
    expect((await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.cafeManager)))[0].companyId).toBe(COMPANIES.cafe);
  });
});

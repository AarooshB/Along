import { describe, expect, it } from "vitest";
import type { Employee, Shift, Weekday } from "../src/contracts";
import { buildWeekShifts } from "../src/local/seeds";
import { ScheduleInputError, solveSchedule } from "../src/local/scheduler/solver";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { toMinutes, weekdayOf } from "../src/util/dates";
import { COMPANIES, filledPositions, findViolations, NEXT_MONDAY, seedOf, SEEDS, svcCtx, testRuntime, USERS } from "./helpers";

const business = seedOf(COMPANIES.cafe);
const MON = "2026-11-23";

const emp = (id: string, maxHours: number, day: Weekday = "monday", start = "08:00", end = "18:00"): Employee => ({
  id,
  name: id.toUpperCase(),
  maxHours,
  availability: [{ day, start, end }],
});
const shift = (id: string, start: string, end: string, requiredEmployees = 1, date = MON): Shift => ({
  id,
  date,
  start,
  end,
  requiredEmployees,
});

describe("seeded demo companies", () => {
  it.each(SEEDS.map((s) => [s.profile.companyId, s] as const))(
    "%s: default week is fully staffed and passes the independent checker",
    (_id, seed) => {
      const shifts = buildWeekShifts(seed.shiftTemplates, NEXT_MONDAY);
      const r = solveSchedule({ employees: seed.employees, shifts });
      expect(r.status).toBe("feasible");
      expect(findViolations(seed.employees, shifts, r)).toEqual([]);
      expect(r.totalHours).toBe(r.requiredHours);
    },
  );

  it("café has 6 employees and 7 days of shifts", () => {
    expect(business.employees).toHaveLength(6);
    const shifts = buildWeekShifts(business.shiftTemplates, NEXT_MONDAY);
    expect(new Set(shifts.map((s) => s.date)).size).toBe(7);
    expect(shifts).toHaveLength(14);
    expect(weekdayOf(shifts[0].date)).toBe("monday");
  });

  it("produces a fully staffed, constraint-respecting schedule", () => {
    const shifts = buildWeekShifts(business.shiftTemplates, NEXT_MONDAY);
    const r = solveSchedule({ employees: business.employees, shifts });
    expect(r.status).toBe("feasible");
    expect(r.feasible).toBe(true);
    expect(r.unfilledShifts).toEqual([]);
    expect(findViolations(business.employees, shifts, r)).toEqual([]);
    expect(filledPositions(r)).toBe(28);
    expect(r.assignments.every((a) => a.requiredRoles?.length)).toBe(true);
    expect(r.totalHours).toBe(r.requiredHours);
    expect(r.totalHours).toBe(r.hoursByEmployee.reduce((s, h) => s + h.hours, 0));
    for (const h of r.hoursByEmployee) expect(h.hours).toBeLessThanOrEqual(h.maxHours);
  });

  it("is deterministic", () => {
    const shifts = buildWeekShifts(business.shiftTemplates, NEXT_MONDAY);
    const a = solveSchedule({ employees: business.employees, shifts });
    const b = solveSchedule({ employees: business.employees, shifts });
    expect(a.assignments).toEqual(b.assignments);
  });
});

describe("scheduling constraints", () => {
  it("never double-books an employee on overlapping shifts", () => {
    const r = solveSchedule({
      employees: [emp("a", 40)],
      shifts: [shift("s1", "09:00", "13:00"), shift("s2", "12:00", "16:00")],
    });
    expect(filledPositions(r)).toBe(1);
    expect(r.status).toBe("infeasible");
  });

  it("allows back-to-back (touching) shifts", () => {
    const r = solveSchedule({
      employees: [emp("a", 40)],
      shifts: [shift("s1", "09:00", "13:00"), shift("s2", "13:00", "17:00")],
    });
    expect(r.status).toBe("feasible");
  });

  it("respects availability windows (day and time)", () => {
    const employees = [emp("a", 40, "monday", "08:00", "12:00"), emp("b", 40, "tuesday"), emp("c", 40)];
    const shifts = [shift("s1", "09:00", "14:00")];
    const r = solveSchedule({ employees, shifts });
    // a ends too early, b is the wrong day: only c can work.
    expect(r.assignments[0].employeeIds).toEqual(["c"]);
    expect(findViolations(employees, shifts, r)).toEqual([]);
  });

  it("respects maximum hours", () => {
    const employees = [emp("a", 8)];
    const shifts = [shift("s1", "08:00", "12:00"), shift("s2", "12:00", "16:00"), shift("s3", "16:00", "18:00")];
    const r = solveSchedule({ employees, shifts });
    expect(r.hoursByEmployee[0].hours).toBe(8);
    expect(filledPositions(r)).toBe(2);
    expect(r.feasible).toBe(false);
    expect(r.unfilledShifts[0].reason).toMatch(/max hours/);
  });

  it("backtracks out of a greedy dead end", () => {
    // Three parallel 12-14 shifts need all three people; only A or B can take 14-16, and A
    // has just 2 hours. The first greedy choice puts A on 14-16, which strands a 12-14 shift,
    // so the solver must undo it.
    const employees = [emp("a", 2, "monday", "10:00", "16:00"), emp("b", 8, "monday", "10:00", "16:00"), emp("c", 8, "monday", "08:00", "14:00")];
    const shifts = [
      shift("p1", "12:00", "14:00"),
      shift("p2", "12:00", "14:00"),
      shift("p3", "12:00", "14:00"),
      shift("late", "14:00", "16:00"),
    ];
    const r = solveSchedule({ employees, shifts });
    expect(r.status).toBe("feasible");
    expect(findViolations(employees, shifts, r)).toEqual([]);
    // A straight greedy pass visits shifts+1 nodes; more means it backtracked.
    expect(r.stats.nodesExplored).toBeGreaterThan(shifts.length + 1);
    expect(r.assignments.find((a) => a.shiftId === "late")!.employeeIds).toEqual(["b"]);
  });

  it("finds the maximum achievable staffing (matches brute force on random small problems)", () => {
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const times = ["08:00", "10:00", "12:00", "14:00", "16:00"];
    for (let trial = 0; trial < 40; trial++) {
      const employees: Employee[] = Array.from({ length: 3 }, (_, i) => {
        const s = Math.floor(rand() * 3);
        return {
          id: `e${i}`,
          name: `E${i}`,
          maxHours: 2 + Math.floor(rand() * 4) * 2,
          availability: [{ day: "monday", start: times[s], end: times[s + 2] }],
        };
      });
      const shifts: Shift[] = Array.from({ length: 4 }, (_, i) => {
        const s = Math.floor(rand() * 4);
        return shift(`s${i}`, times[s], times[s + 1], 1 + Math.floor(rand() * 2));
      });
      const r = solveSchedule({ employees, shifts });
      expect(findViolations(employees, shifts, r)).toEqual([]);
      expect(filledPositions(r)).toBe(bruteForceMax(employees, shifts));
      expect(r.feasible).toBe(filledPositions(r) === shifts.reduce((n, s) => n + s.requiredEmployees, 0));
    }
  });
});

describe("infeasible and oversized requests", () => {
  it("returns a clear infeasible result when too few employees are available", () => {
    const r = solveSchedule({
      employees: [emp("a", 40), emp("b", 40)],
      shifts: [shift("big", "09:00", "17:00", 3)],
    });
    expect(r.status).toBe("infeasible");
    expect(r.feasible).toBe(false);
    expect(r.stats.searchComplete).toBe(true);
    expect(r.message).toMatch(/No valid schedule/);
    expect(r.unfilledShifts).toEqual([
      expect.objectContaining({ shiftId: "big", required: 3, assigned: 2, reason: expect.stringMatching(/only 2 employee/) }),
    ]);
    // Best partial schedule is still returned.
    expect(r.assignments[0].employeeIds).toEqual(["a", "b"]);
  });

  it("reports a shift that nobody can work", () => {
    const r = solveSchedule({ employees: [emp("a", 40, "tuesday")], shifts: [shift("s", "09:00", "10:00")] });
    expect(r.status).toBe("infeasible");
    expect(r.unfilledShifts[0].reason).toMatch(/only 0 .*nobody/);
  });

  it("refuses requests beyond the documented problem-size limit", () => {
    const employees = Array.from({ length: 21 }, (_, i) => emp(`e${i}`, 40));
    const r = solveSchedule({ employees, shifts: [shift("s", "09:00", "10:00")] });
    expect(r.status).toBe("too_large");
    expect(r.message).toMatch(/max 20 employees/);
  });

  it("returns best partial result when the search budget runs out", () => {
    const shifts = buildWeekShifts(business.shiftTemplates, NEXT_MONDAY);
    const r = solveSchedule({ employees: business.employees, shifts }, { maxNodes: 5 });
    expect(r.status).toBe("search_limit_reached");
    expect(r.stats.searchComplete).toBe(false);
  });

  it("rejects malformed problems", () => {
    expect(() => solveSchedule({ employees: [emp("a", 8)], shifts: [shift("s", "12:00", "09:00")] })).toThrow(
      ScheduleInputError,
    );
    expect(() => solveSchedule({ employees: [emp("a", 8), emp("a", 8)], shifts: [] })).toThrow(/Duplicate employee/);
  });
});

describe("LocalSchedulingService (company-scoped)", () => {
  const make = () => testRuntime(new MockLLMClient([]));

  it("defaults to next week with the company's stored roster and saves a draft for that company", async () => {
    const rt = make();
    const cafe = await svcCtx(rt, USERS.cafeManager);
    const r = await rt.services.scheduling.generateSchedule(cafe, {});
    expect(r.weekStart).toBe(NEXT_MONDAY);
    expect(r.feasible).toBe(true);
    expect(r.companyId).toBe(COMPANIES.cafe);
    expect(r.draftId).toBe(1);
    const drafts = await rt.services.scheduling.listDrafts(cafe);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ id: 1, companyId: COMPANIES.cafe, status: "draft", weekStart: NEXT_MONDAY });
    expect(drafts[0].result.assignments).toEqual(r.assignments);
    // Drafts are isolated per company.
    expect(await rt.services.scheduling.listDrafts(await svcCtx(rt, USERS.retailManager))).toHaveLength(0);
  });

  it("uses each company's own roster", async () => {
    const rt = make();
    const t = await rt.services.scheduling.generateSchedule(await svcCtx(rt, USERS.tutoringManager), { saveDraft: false });
    const names = new Set(t.assignments.flatMap((a) => a.employeeNames));
    expect(names.has("Sam Lee")).toBe(true);
    expect(names.has("Maya Chen")).toBe(false);
    expect(t.assignments).toHaveLength(6); // Mon-Fri afternoons + Saturday
  });

  it("does not save infeasible schedules, or when saveDraft is false", async () => {
    const rt = make();
    const ctx = await svcCtx(rt, USERS.cafeManager);
    const infeasible = await rt.services.scheduling.generateSchedule(ctx, {
      employees: [emp("a", 40)],
      shifts: [shift("s", "09:00", "10:00", 2)],
    });
    expect(infeasible.draftId).toBeUndefined();
    const noSave = await rt.services.scheduling.generateSchedule(ctx, { saveDraft: false });
    expect(noSave.feasible).toBe(true);
    expect(noSave.draftId).toBeUndefined();
    expect(await rt.services.scheduling.listDrafts(ctx)).toHaveLength(0);
  });

  it("uses explicit shifts and infers weekStart from them", async () => {
    const rt = make();
    const r = await rt.services.scheduling.generateSchedule(await svcCtx(rt, USERS.cafeManager), {
      employees: [emp("a", 40, "tuesday")],
      shifts: [shift("t", "09:00", "10:00", 1, "2026-12-01")],
    });
    expect(r.weekStart).toBe("2026-12-01");
    expect(r.feasible).toBe(true);
  });
});

/** Exhaustive reference: max filled positions over every valid assignment. */
function bruteForceMax(employees: Employee[], shifts: Shift[]): number {
  const options = shifts.map((s) => {
    const subsets: number[][] = [];
    const n = employees.length;
    for (let mask = 0; mask < 1 << n; mask++) {
      const members = [...Array(n).keys()].filter((i) => mask & (1 << i));
      if (members.length <= s.requiredEmployees) subsets.push(members);
    }
    return subsets;
  });
  let best = 0;
  const pick = (i: number, chosen: number[][]) => {
    if (i === shifts.length) {
      if (valid(chosen)) best = Math.max(best, chosen.reduce((a, c) => a + c.length, 0));
      return;
    }
    for (const o of options[i]) pick(i + 1, [...chosen, o]);
  };
  const valid = (chosen: number[][]) => {
    const hours = new Array(employees.length).fill(0);
    for (let i = 0; i < shifts.length; i++) {
      const s = shifts[i];
      const st = toMinutes(s.start);
      const en = toMinutes(s.end);
      for (const e of chosen[i]) {
        const ok = employees[e].availability.some(
          (w) => w.day === weekdayOf(s.date) && toMinutes(w.start) <= st && toMinutes(w.end) >= en,
        );
        if (!ok) return false;
        hours[e] += (en - st) / 60;
        for (let j = 0; j < i; j++) {
          if (chosen[j].includes(e) && shifts[j].date === s.date) {
            if (st < toMinutes(shifts[j].end) && toMinutes(shifts[j].start) < en) return false;
          }
        }
      }
    }
    return hours.every((h, e) => h <= employees[e].maxHours);
  };
  pick(0, []);
  return best;
}

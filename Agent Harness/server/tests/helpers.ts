import { resolve } from "node:path";
import { createRuntime, type RuntimeOverrides } from "../src/bootstrap";
import { config, type AppConfig } from "../src/config";
import type { Employee, ScheduleResult, Shift } from "../src/contracts";
import type { LLMClient } from "../src/harness/types";
import { toMinutes, weekdayOf } from "../src/util/dates";

/** Wednesday 2026-11-18, 10:00 in Los Angeles. "Next week" starts Monday 2026-11-23. */
export const FIXED_NOW = new Date("2026-11-18T18:00:00Z");
export const NEXT_MONDAY = "2026-11-23";

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...config,
    dbPath: ":memory:",
    traceLog: false,
    companyProfilePath: resolve("server/data/company-profile.json"),
    sampleBusinessPath: resolve("server/data/sample-business.json"),
    ...overrides,
  };
}

export function testRuntime(llm: LLMClient, overrides: Omit<RuntimeOverrides, "llm"> = {}) {
  return createRuntime(testConfig(), { llm, clock: () => FIXED_NOW, ...overrides });
}

/**
 * Independent checker for every hard scheduling constraint. Returns a list of
 * violations (empty = valid). Deliberately does not reuse solver internals.
 */
export function findViolations(employees: Employee[], shifts: Shift[], result: ScheduleResult): string[] {
  const v: string[] = [];
  const byId = new Map(employees.map((e) => [e.id, e]));
  const shiftById = new Map(shifts.map((s) => [s.id, s]));
  const worked = new Map<string, { date: string; start: number; end: number; id: string }[]>();

  for (const a of result.assignments) {
    const s = shiftById.get(a.shiftId);
    if (!s) {
      v.push(`unknown shift ${a.shiftId}`);
      continue;
    }
    if (a.employeeIds.length > s.requiredEmployees) v.push(`${s.id} overstaffed`);
    if (new Set(a.employeeIds).size !== a.employeeIds.length) v.push(`${s.id} has duplicate employee`);
    const start = toMinutes(s.start);
    const end = toMinutes(s.end);
    for (const eid of a.employeeIds) {
      const e = byId.get(eid);
      if (!e) {
        v.push(`unknown employee ${eid}`);
        continue;
      }
      const day = weekdayOf(s.date);
      const ok = e.availability.some(
        (w) => w.day === day && toMinutes(w.start) <= start && toMinutes(w.end) >= end,
      );
      if (!ok) v.push(`${e.name} not available for ${s.id}`);
      const list = worked.get(eid) ?? [];
      for (const w of list) {
        if (w.date === s.date && start < w.end && w.start < end) v.push(`${e.name} double-booked ${w.id} & ${s.id}`);
      }
      list.push({ date: s.date, start, end, id: s.id });
      worked.set(eid, list);
    }
  }
  for (const [eid, list] of worked) {
    const hours = list.reduce((h, w) => h + (w.end - w.start) / 60, 0);
    const e = byId.get(eid)!;
    if (hours > e.maxHours + 1e-9) v.push(`${e.name} works ${hours}h > max ${e.maxHours}h`);
  }
  return v;
}

export function filledPositions(result: ScheduleResult): number {
  return result.assignments.reduce((n, a) => n + a.employeeIds.length, 0);
}

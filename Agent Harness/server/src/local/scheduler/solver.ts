/**
 * Deterministic shift scheduler: exhaustive backtracking with branch-and-bound.
 *
 * TEMPORARY local implementation of the scheduling capability. The Action
 * Engine's scheduling API will replace it behind the `SchedulingService` contract.
 *
 * Hard constraints (never violated):
 *   - An employee is only assigned when one of their availability windows for that
 *     weekday fully covers the shift.
 *   - Role requirements: a shift with `requiredRoles: [{role, count}]` gets its
 *     role positions filled only by people whose `role` or `qualifiedRoles`
 *     match (case-insensitive). Remaining positions can be filled by anyone.
 *   - An employee never works two overlapping shifts.
 *   - An employee never exceeds `maxHours` across all shifts in the request.
 *   - A shift never gets more than `requiredEmployees` people.
 *
 * Objective: fill every required position. If that is impossible, return the
 * schedule that fills the MOST positions and mark it infeasible.
 *
 * Algorithm:
 *   0. Split each shift into position groups: one per role requirement plus one
 *      "any role" group for the rest. The overlap constraint guarantees nobody
 *      fills two groups of the same shift.
 *   1. Pre-compute each group's eligible employees (availability + role + duration <= maxHours).
 *   2. Order shifts most-constrained first (fewest spare eligible employees).
 *   3. Depth-first search over shifts; for each shift try every combination of
 *      currently-free eligible employees, largest staffing first, candidates
 *      ordered by fewest hours so far (spreads hours fairly). Deterministic.
 *   4. Branch-and-bound: prune when (filled so far + optimistic remaining) cannot
 *      beat the best schedule found. Stop as soon as a schedule reaches the
 *      global upper bound (all positions filled, or the max achievable).
 *
 * PROBLEM-SIZE LIMIT: exhaustive search is exponential in the worst case, so
 * requests are capped at SCHEDULER_LIMITS (20 employees, 60 shifts, 120 positions)
 * and a search budget of 200,000 nodes. Beyond the size cap the solver refuses
 * (`too_large`); if the node budget runs out it returns the best partial result
 * found so far (`search_limit_reached`). Typical small-business weeks (5-15 staff,
 * 14-30 shifts) solve in milliseconds.
 */
import type {
  Employee,
  ScheduleResult,
  Shift,
  ShiftAssignment,
  UnfilledShift,
} from "../../contracts";
import { isValidDate, toMinutes, weekdayOf } from "../../util/dates";

export const SCHEDULER_LIMITS = {
  maxEmployees: 20,
  maxShifts: 60,
  /** Total required positions (sum of requiredEmployees). */
  maxSlots: 120,
  /** Search-tree nodes before giving up and returning the best partial schedule. */
  maxNodes: 200_000,
};

export type SchedulerLimits = typeof SCHEDULER_LIMITS;

export class ScheduleInputError extends Error {}

export interface ScheduleProblem {
  employees: Employee[];
  shifts: Shift[];
}

/** Solver output; the service layer adds weekStart/draftId. */
export type SolveResult = Omit<ScheduleResult, "weekStart" | "draftId">;

/** One group of positions within a shift (a role requirement, or "any role"). */
interface PreparedShift {
  shift: Shift;
  /** Index of the parent shift in the input. */
  parent: number;
  /** null = any role. */
  role: string | null;
  /** Positions in this group. */
  count: number;
  start: number;
  end: number;
  minutes: number;
  eligible: number[]; // employee indices
}

export function hasRole(e: Employee, role: string): boolean {
  const want = role.trim().toLowerCase();
  return (
    (e.role ?? "").trim().toLowerCase() === want ||
    (e.qualifiedRoles ?? []).some((r) => r.trim().toLowerCase() === want)
  );
}

export function solveSchedule(
  problem: ScheduleProblem,
  limits: Partial<SchedulerLimits> = {},
): SolveResult {
  const started = performance.now();
  const lim = { ...SCHEDULER_LIMITS, ...limits };
  const { employees, shifts } = problem;
  validateProblem(problem);

  const totalRequired = shifts.reduce((s, sh) => s + sh.requiredEmployees, 0);
  const baseStats = {
    employees: employees.length,
    shifts: shifts.length,
    slots: totalRequired,
    nodesExplored: 0,
    searchComplete: false,
    durationMs: 0,
  };

  if (
    employees.length > lim.maxEmployees ||
    shifts.length > lim.maxShifts ||
    totalRequired > lim.maxSlots
  ) {
    return {
      status: "too_large",
      feasible: false,
      message:
        `Request exceeds the local scheduler's problem-size limit ` +
        `(max ${lim.maxEmployees} employees, ${lim.maxShifts} shifts, ${lim.maxSlots} positions; ` +
        `got ${employees.length}, ${shifts.length}, ${totalRequired}). Split it into smaller periods.`,
      assignments: [],
      totalHours: 0,
      requiredHours: 0,
      hoursByEmployee: [],
      unfilledShifts: [],
      stats: { ...baseStats, durationMs: elapsed(started) },
    };
  }

  // 0+1. Position groups and their eligibility.
  const prepared: PreparedShift[] = [];
  shifts.forEach((shift, parent) => {
    const start = toMinutes(shift.start);
    const end = toMinutes(shift.end);
    const minutes = end - start;
    const day = weekdayOf(shift.date);
    const available = employees
      .map((e, idx) => ({ e, idx }))
      .filter(
        ({ e }) =>
          e.maxHours * 60 >= minutes &&
          e.availability.some(
            (w) => w.day === day && toMinutes(w.start) <= start && toMinutes(w.end) >= end,
          ),
      );
    const groups: { role: string | null; count: number }[] = (shift.requiredRoles ?? []).map((r) => ({
      role: r.role,
      count: r.count,
    }));
    const rest = shift.requiredEmployees - groups.reduce((n, g) => n + g.count, 0);
    if (rest > 0) groups.push({ role: null, count: rest });
    for (const g of groups) {
      const eligible = available
        .filter(({ e }) => g.role === null || hasRole(e, g.role))
        .map(({ idx }) => idx);
      prepared.push({ shift, parent, role: g.role, count: g.count, start, end, minutes, eligible });
    }
  });

  // 2. Most-constrained first; ties broken chronologically, then by id (deterministic).
  const order = [...prepared].sort(
    (a, b) =>
      a.eligible.length - a.count - (b.eligible.length - b.count) ||
      a.shift.date.localeCompare(b.shift.date) ||
      a.start - b.start ||
      a.shift.id.localeCompare(b.shift.id) ||
      (a.role ?? "~").localeCompare(b.role ?? "~"),
  );
  const n = order.length;

  // Optimistic bound: positions still fillable from shift i onward.
  const upper = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    upper[i] = upper[i + 1] + Math.min(order[i].count, order[i].eligible.length);
  }
  const globalUpper = upper[0];

  // 3. Search state.
  const minutesUsed = new Array<number>(employees.length).fill(0);
  const busy: { date: string; start: number; end: number }[][] = employees.map(() => []);
  const chosen: number[][] = order.map(() => []);
  let best = { filled: -1, chosen: chosen.map((c) => [...c]) };
  let nodes = 0;
  let aborted = false;
  let done = false;

  const canWork = (e: number, s: PreparedShift) =>
    minutesUsed[e] + s.minutes <= employees[e].maxHours * 60 &&
    !busy[e].some((b) => b.date === s.shift.date && s.start < b.end && b.start < s.end);

  const dfs = (i: number, filled: number): void => {
    if (done || aborted) return;
    if (++nodes > lim.maxNodes) {
      aborted = true;
      return;
    }
    if (i === n) {
      if (filled > best.filled) {
        best = { filled, chosen: chosen.map((c) => [...c]) };
        if (filled === globalUpper) done = true; // optimal: can't do better
      }
      return;
    }
    if (filled + upper[i] <= best.filled) return; // can't beat best

    const s = order[i];
    const candidates = s.eligible
      .filter((e) => canWork(e, s))
      .sort((a, b) => minutesUsed[a] - minutesUsed[b] || a - b);
    const maxK = Math.min(s.count, candidates.length);

    for (let k = maxK; k >= 0; k--) {
      if (filled + k + upper[i + 1] <= best.filled) break; // smaller k is only worse
      for (const combo of combinations(candidates, k)) {
        for (const e of combo) {
          minutesUsed[e] += s.minutes;
          busy[e].push({ date: s.shift.date, start: s.start, end: s.end });
        }
        chosen[i] = combo;
        dfs(i + 1, filled + k);
        for (const e of combo) {
          minutesUsed[e] -= s.minutes;
          busy[e].pop();
        }
        chosen[i] = [];
        if (done || aborted) return;
      }
    }
  };

  dfs(0, 0);

  // 4. Build the result from the best schedule found (merge groups back into shifts).
  const groupAssigned = new Map<PreparedShift, number[]>();
  order.forEach((g, i) => groupAssigned.set(g, best.chosen[i] ?? []));
  const groupsByParent = shifts.map((_, parent) => prepared.filter((g) => g.parent === parent));
  const assignedByParent = groupsByParent.map((groups) =>
    groups.flatMap((g) => groupAssigned.get(g) ?? []).sort((a, b) => a - b),
  );

  const chronological = shifts
    .map((shift, parent) => ({ shift, parent, start: toMinutes(shift.start), end: toMinutes(shift.end) }))
    .sort(
      (a, b) =>
        a.shift.date.localeCompare(b.shift.date) || a.start - b.start || a.shift.id.localeCompare(b.shift.id),
    );

  const assignments: ShiftAssignment[] = chronological.map(({ shift, parent, start, end }) => {
    const ids = assignedByParent[parent];
    return {
      shiftId: shift.id,
      date: shift.date,
      weekday: weekdayOf(shift.date),
      start: shift.start,
      end: shift.end,
      ...(shift.label ? { label: shift.label } : {}),
      hours: round2((end - start) / 60),
      requiredEmployees: shift.requiredEmployees,
      ...(shift.requiredRoles?.length ? { requiredRoles: shift.requiredRoles } : {}),
      employeeIds: ids.map((e) => employees[e].id),
      employeeNames: ids.map((e) => employees[e].name),
    };
  });

  const hoursUsed = new Array<number>(employees.length).fill(0);
  for (const g of prepared) for (const e of groupAssigned.get(g) ?? []) hoursUsed[e] += g.minutes;

  const names = (idx: number[]) => idx.map((e) => employees[e].name).join(", ") || "nobody";
  const unfilledShifts: UnfilledShift[] = chronological
    .filter(({ shift, parent }) => assignedByParent[parent].length < shift.requiredEmployees)
    .map(({ shift, parent }) => {
      const assigned = assignedByParent[parent].length;
      const shortGroups = groupsByParent[parent].filter((g) => (groupAssigned.get(g)?.length ?? 0) < g.count);
      const reasons = shortGroups.map((g) => {
        const what = g.role ? `${g.count} ${g.role}` : `${g.count} more staff`;
        return g.eligible.length < g.count
          ? `Needs ${what}, but only ${g.eligible.length} ${g.role ? "qualified " : ""}employee(s) are available for this time slot (${names(g.eligible)}).`
          : `Needs ${what}; enough people are available in principle (${names(g.eligible)}), but staffing it would exceed someone's max hours or overlap with another shift.`;
      });
      const missingRoles = shortGroups
        .filter((g) => g.role)
        .map((g) => ({ role: g.role!, required: g.count, assigned: groupAssigned.get(g)?.length ?? 0 }));
      return {
        shiftId: shift.id,
        date: shift.date,
        start: shift.start,
        end: shift.end,
        ...(shift.label ? { label: shift.label } : {}),
        required: shift.requiredEmployees,
        assigned,
        ...(missingRoles.length ? { missingRoles } : {}),
        reason: reasons.join(" "),
      };
    });

  const filled = Math.max(best.filled, 0);
  const totalMinutes = hoursUsed.reduce((a, b) => a + b, 0);
  const requiredMinutes = prepared.reduce((s, p) => s + p.minutes * p.count, 0);
  const feasible = filled === totalRequired;
  const provenInfeasible = globalUpper < totalRequired || !aborted;
  const status = feasible ? "feasible" : provenInfeasible ? "infeasible" : "search_limit_reached";

  const message = feasible
    ? `All ${shifts.length} shifts fully staffed (${round2(totalMinutes / 60)} hours across ${
        hoursUsed.filter((m) => m > 0).length
      } employees).`
    : status === "infeasible"
      ? `No valid schedule can fully staff every shift under the given availability, overlap and ` +
        `max-hours constraints. ${aborted ? "Best found within the search budget" : "Best possible"}: ` +
        `${filled} of ${totalRequired} positions filled; ` +
        `${unfilledShifts.length} shift(s) understaffed.`
      : `Search budget of ${lim.maxNodes} nodes exhausted before a fully staffed schedule was found. ` +
        `Best found: ${filled} of ${totalRequired} positions filled. A full schedule may still exist.`;

  return {
    status,
    feasible,
    message,
    assignments,
    totalHours: round2(totalMinutes / 60),
    requiredHours: round2(requiredMinutes / 60),
    hoursByEmployee: employees.map((e, idx) => ({
      employeeId: e.id,
      name: e.name,
      hours: round2(hoursUsed[idx] / 60),
      maxHours: e.maxHours,
    })),
    unfilledShifts,
    stats: {
      ...baseStats,
      nodesExplored: nodes,
      searchComplete: !aborted,
      durationMs: elapsed(started),
    },
  };
}

function validateProblem({ employees, shifts }: ScheduleProblem): void {
  const empIds = new Set<string>();
  for (const e of employees) {
    if (empIds.has(e.id)) throw new ScheduleInputError(`Duplicate employee id "${e.id}"`);
    empIds.add(e.id);
    if (!(e.maxHours >= 0)) throw new ScheduleInputError(`Employee "${e.id}" has invalid maxHours`);
    for (const w of e.availability) {
      if (toMinutes(w.end) <= toMinutes(w.start)) {
        throw new ScheduleInputError(
          `Employee "${e.id}" availability on ${w.day} ends before it starts (${w.start}-${w.end})`,
        );
      }
    }
  }
  const shiftIds = new Set<string>();
  for (const s of shifts) {
    if (shiftIds.has(s.id)) throw new ScheduleInputError(`Duplicate shift id "${s.id}"`);
    shiftIds.add(s.id);
    if (!isValidDate(s.date)) throw new ScheduleInputError(`Shift "${s.id}" has invalid date "${s.date}"`);
    if (toMinutes(s.end) <= toMinutes(s.start)) {
      throw new ScheduleInputError(
        `Shift "${s.id}" ends before it starts (${s.start}-${s.end}); overnight shifts are not supported`,
      );
    }
    if (!Number.isInteger(s.requiredEmployees) || s.requiredEmployees < 1) {
      throw new ScheduleInputError(`Shift "${s.id}" requiredEmployees must be a positive integer`);
    }
    const roleTotal = (s.requiredRoles ?? []).reduce((n, r) => n + r.count, 0);
    if (roleTotal > s.requiredEmployees) {
      throw new ScheduleInputError(
        `Shift "${s.id}" requires ${roleTotal} role positions but only ${s.requiredEmployees} employees`,
      );
    }
  }
}

/** All k-element combinations of `items`, in lexicographic order of positions. */
function* combinations<T>(items: T[], k: number, start = 0, acc: T[] = []): Generator<T[]> {
  if (acc.length === k) {
    yield [...acc];
    return;
  }
  for (let i = start; i <= items.length - (k - acc.length); i++) {
    acc.push(items[i]);
    yield* combinations(items, k, i + 1, acc);
    acc.pop();
  }
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function elapsed(started: number): number {
  return Math.round((performance.now() - started) * 100) / 100;
}

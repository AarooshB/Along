/**
 * What a person's assistant can say about them, computed in code from the stored data:
 * roster availability, skills and hour limits, the latest draft (with approved coverage), and the
 * person's own staff texts. No model call.
 *
 * Privacy: the result is a public answer (yes / no / maybe plus a coarse reason). Why someone
 * is unavailable (a DM, time off, a personal note) never leaves this module.
 */
import type { Employee, RoleRequirement, ScheduleDraft, ShiftAssignment } from "../contracts";
import { toMinutes, weekdayOf } from "../util/dates";
import type { ExtractedConstraint } from "../scheduling/intake";
import type { AvailabilityAnswer, PublicReason } from "./protocol";

export interface Assessment {
  answer: AvailabilityAnswer;
  reason: PublicReason;
}

const overlaps = (aStart: string, aEnd: string, bStart: string, bEnd: string) =>
  toMinutes(aStart) < toMinutes(bEnd) && toMinutes(bStart) < toMinutes(aEnd);

/** Can `employee` take `shift` in place of `replacing`? */
export async function assessCover(input: {
  employee: Employee;
  shift: ShiftAssignment;
  replacing: string;
  draft: ScheduleDraft;
  roster: Employee[];
  constraints: ExtractedConstraint[];
}): Promise<Assessment> {
  const { employee: e, shift, draft, roster } = input;
  if (shift.employeeIds.includes(e.id)) return { answer: "no", reason: "already_working" };
  if (e.approvedTimeOff?.some((t) => t.date === shift.date &&
    (!t.start || !t.end || overlaps(t.start, t.end, shift.start, shift.end)))) {
    return { answer: "no", reason: "not_available" };
  }
  const busy = draft.result.assignments.some((a) => a.date === shift.date && a.shiftId !== shift.shiftId &&
    a.employeeIds.includes(e.id) && overlaps(a.start, a.end, shift.start, shift.end));
  if (busy) return { answer: "no", reason: "already_working" };

  const day = weekdayOf(shift.date);
  const window = e.availability.some((w) => w.day === day &&
    toMinutes(w.start) <= toMinutes(shift.start) && toMinutes(w.end) >= toMinutes(shift.end));
  if (!window) return { answer: "no", reason: "not_available" };

  const worked = draft.result.hoursByEmployee.find((h) => h.employeeId === e.id)?.hours ?? 0;
  if (worked + shift.hours > e.maxHours + 1e-9) return { answer: "no", reason: "over_hours" };

  if (shift.requiredRoles?.length) {
    const byId = new Map(roster.map((p) => [p.id, p]));
    const before = shift.employeeIds.map((id) => byId.get(id)).filter((p): p is Employee => !!p);
    const after = [...before.filter((p) => p.id !== input.replacing), e];
    if (filledSlots(after, shift.requiredRoles) < filledSlots(before, shift.requiredRoles)) {
      return { answer: "no", reason: "not_qualified" };
    }
  }

  let maybe = false;
  for (const c of input.constraints) {
    if (c.employeeId !== e.id || (c.kind !== "unavailable" && c.kind !== "available_only")) continue;
    const sameDay = c.date ? c.date === shift.date : c.weekday ? c.weekday === day : true;
    if (!sameDay) continue;
    if (c.kind === "unavailable") {
      const hit = !c.start && !c.end ? true : overlaps(c.start ?? "00:00", c.end ?? "24:00", shift.start, shift.end);
      if (!hit) continue;
    } else {
      // "only available until 5": the shift must fit inside the stated window.
      const fits = toMinutes(c.start ?? "00:00") <= toMinutes(shift.start) && toMinutes(c.end ?? "24:00") >= toMinutes(shift.end);
      if (fits) continue;
    }
    if (c.status === "apply") return { answer: "no", reason: "not_available" };
    if (c.status === "needs_confirmation") maybe = true;
  }
  return maybe ? { answer: "maybe", reason: "unsure" } : { answer: "yes", reason: "free" };
}

/** Largest number of required slots these people can fill (bipartite matching). */
export function filledSlots(people: Employee[], requirements: RoleRequirement[]): number {
  const slots = requirements.flatMap((r) => Array.from({ length: r.count }, () => r));
  const matchOf = new Array<number>(people.length).fill(-1);
  const fits = (p: Employee, r: RoleRequirement) => {
    const roles = [p.role ?? "", ...(p.qualifiedRoles ?? [])].map((x) => x.toLowerCase());
    const skills = new Set((p.skills ?? []).map((s) => s.toLowerCase()));
    return (!r.role || roles.includes(r.role.toLowerCase())) && (r.skills ?? []).every((s) => skills.has(s.toLowerCase()));
  };
  const tryAssign = (slot: number, seen: Set<number>): boolean => {
    for (let p = 0; p < people.length; p++) {
      if (seen.has(p) || !fits(people[p], slots[slot])) continue;
      seen.add(p);
      if (matchOf[p] === -1 || tryAssign(matchOf[p], seen)) {
        matchOf[p] = slot;
        return true;
      }
    }
    return false;
  };
  let filled = 0;
  for (let slot = 0; slot < slots.length; slot++) if (tryAssign(slot, new Set())) filled++;
  return filled;
}

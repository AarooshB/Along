import type { ScheduleResult, SchedulingService } from "../contracts";
import { scheduleRequestSchema } from "../contracts/schemas";
import { defineTool } from "../harness/toolRegistry";

export function createScheduleTool(service: SchedulingService) {
  return defineTool({
    name: "generate_schedule",
    description:
      "Generate an employee shift schedule for a 7-day week with a deterministic solver " +
      "(respects availability, max hours, no overlapping shifts, required staffing). " +
      "For requests like 'generate next week's schedule' call it with {} (or just weekStart) " +
      "and the company's stored employees and standard shifts are used. Only pass employees/shifts " +
      "if the user explicitly provides them. Never invent a schedule yourself.",
    inputSchema: scheduleRequestSchema,
    resultKind: "schedule",
    examples: SCHEDULE_EXAMPLES,
    execute: (input) => service.generateSchedule(input),
    formatForModel: summarizeSchedule,
  });
}

/** Compact text for a small model; the full JSON goes to the UI/trace. */
export function summarizeSchedule(r: ScheduleResult): string {
  const lines = r.assignments.map(
    (a) =>
      `${a.weekday.slice(0, 3)} ${a.date} ${a.label ?? ""} ${a.start}-${a.end}: ` +
      `${a.employeeNames.join(", ") || "(nobody)"}` +
      (a.employeeIds.length < a.requiredEmployees ? ` [needs ${a.requiredEmployees}]` : ""),
  );
  return JSON.stringify({
    status: r.status,
    feasible: r.feasible,
    message: r.message,
    weekStart: r.weekStart,
    savedDraftId: r.draftId ?? null,
    totalHours: r.totalHours,
    hoursByEmployee: r.hoursByEmployee.map((h) => `${h.name}: ${h.hours}/${h.maxHours}h`),
    unfilledShifts: r.unfilledShifts.map((u) => `${u.date} ${u.start}-${u.end} (${u.assigned}/${u.required}): ${u.reason}`),
    shifts: lines,
    note: "The full schedule table is shown to the user in the UI. Summarize; do not list every shift unless asked.",
  });
}

const SCHEDULE_EXAMPLES = [
  { label: "Next week (stored roster + standard shifts)", input: {} },
  { label: "Specific week", input: { weekStart: "2026-11-30" } },
  {
    label: "Custom small problem (feasible)",
    input: {
      employees: [
        { id: "a", name: "Alex", maxHours: 16, availability: [{ day: "monday", start: "08:00", end: "18:00" }] },
        { id: "b", name: "Bea", maxHours: 8, availability: [{ day: "monday", start: "08:00", end: "13:00" }] },
      ],
      shifts: [
        { id: "mon-am", date: "2026-11-23", start: "08:00", end: "12:00", requiredEmployees: 2 },
        { id: "mon-pm", date: "2026-11-23", start: "12:00", end: "18:00", requiredEmployees: 1 },
      ],
      saveDraft: false,
    },
  },
  {
    label: "Infeasible (needs 3, only 2 available)",
    input: {
      employees: [
        { id: "a", name: "Alex", maxHours: 40, availability: [{ day: "monday", start: "08:00", end: "18:00" }] },
        { id: "b", name: "Bea", maxHours: 40, availability: [{ day: "monday", start: "08:00", end: "18:00" }] },
      ],
      shifts: [{ id: "mon", date: "2026-11-23", start: "09:00", end: "17:00", requiredEmployees: 3 }],
    },
  },
];

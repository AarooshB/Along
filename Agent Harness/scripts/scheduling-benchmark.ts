import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SolverProblem } from "../server/src/adapters/scheduling";
import { createRuntime } from "../server/src/bootstrap";
import { config } from "../server/src/config";
import type { ScheduleRequest, ScheduleResult } from "../server/src/contracts";
import type { ToolResultSummary } from "../server/src/harness/types";
import { addDays, weekdayOf, WEEKDAYS } from "../server/src/util/dates";
import { OllamaClient } from "../server/src/llm/ollamaClient";

const cafe = "cafe-manager";
const tutors = "tutoring-manager";
const retail = "retail-manager";
const nextWeek = "2026-11-23";
const reference = new Date("2026-11-18T18:00:00Z");
const impossibleSaturday = [
  { employee: "Jordan", date: "2026-11-28" },
  { employee: "Theo", date: "2026-11-28" },
];
type Expected = {
  tool: "generate_schedule" | "get_schedule" | "validate_schedule" | null;
  start?: string;
  end?: string;
  success?: "feasible" | "infeasible";
  unavailability?: ScheduleRequest["unavailability"];
  availabilityLimits?: ScheduleRequest["availabilityLimits"];
  error?: "not_found" | "validation_error";
  reply?: RegExp;
  setup?: ScheduleRequest;
  emptyCompany?: boolean;
};
type Scenario = { id: string; user: string; prompt: string; expected: Expected };

const generate = (start = nextWeek, changes: Partial<Expected> = {}): Expected =>
  ({ tool: "generate_schedule", start, success: "feasible", ...changes });
const scenarios: Scenario[] = [
  { id: "next-week", user: cafe, prompt: "Generate next week’s café schedule.", expected: generate() },
  { id: "named-week", user: tutors, prompt: "Build the tutor schedule for the week of November 30.", expected: generate("2026-11-30") },
  { id: "short-range", user: retail, prompt: "Make our staff schedule from December 1 through December 3, 2026.", expected: generate("2026-12-01", { end: "2026-12-03" }) },
  { id: "this-week", user: retail, prompt: "Draft this week’s store schedule, starting Monday.", expected: generate("2026-11-16") },
  { id: "single-day", user: cafe, prompt: "Schedule staff for Friday November 27 only.", expected: generate("2026-11-27", { end: "2026-11-27" }) },
  { id: "weekday-absence", user: cafe, prompt: "Draft next week’s schedule. Priya is off on Wednesday.", expected: generate(nextWeek, {
    success: "infeasible", unavailability: [{ employee: "Priya", date: "2026-11-25" }],
  }) },
  { id: "tutor-absence", user: tutors, prompt: "Make next week’s schedule with Nora unavailable Friday.", expected: generate(nextWeek, {
    unavailability: [{ employee: "Nora", date: "2026-11-27" }],
  }) },
  { id: "coverage-shortage", user: cafe, prompt: "Jordan and Theo are both out Saturday the 28th. Generate next week’s schedule and tell me what couldn’t be filled.", expected: generate(nextWeek, {
    success: "infeasible", unavailability: impossibleSaturday, reply: /2026-11-28.*Shift Manager/is,
  }) },
  { id: "retail-absence", user: retail, prompt: "Schedule next week and leave Alex off Thursday.", expected: generate(nextWeek, {
    unavailability: [{ employee: "Alex", date: "2026-11-26" }],
  }) },
  { id: "mornings", user: cafe, prompt: "Generate next week’s rota. Sam can only work mornings.", expected: generate(nextWeek, {
    success: "infeasible", availabilityLimits: [{ employee: "Sam", end: "12:00" }],
  }) },
  { id: "mornings-on-date", user: cafe, prompt: "Make next week’s schedule. Sam Okafor can only work up to noon on Saturday.", expected: generate(nextWeek, {
    availabilityLimits: [{ employee: "Sam Okafor", date: "2026-11-28", end: "12:00" }],
  }) },
  { id: "later-start", user: tutors, prompt: "Generate next week’s schedule. Sam Lee can only start at 4 pm on Monday.", expected: generate(nextWeek, {
    availabilityLimits: [{ employee: "Sam Lee", date: "2026-11-23", start: "16:00" }],
  }) },
  { id: "timed-absence", user: cafe, prompt: "Schedule the week of November 23. Theo is unavailable on Tuesday between noon and 3 pm.", expected: generate(nextWeek, {
    success: "infeasible", unavailability: [{ employee: "Theo", date: "2026-11-24", start: "12:00", end: "15:00" }],
  }) },
  { id: "two-weeks", user: tutors, prompt: "Generate a draft covering November 23 through December 6, inclusive.", expected: generate(nextWeek, { end: "2026-12-06" }) },
  { id: "two-kinds-of-change", user: cafe, prompt: "Generate next week’s schedule. Theo can’t work Tuesday, and Sam can only work mornings.", expected: generate(nextWeek, {
    success: "infeasible", unavailability: [{ employee: "Theo", date: "2026-11-24" }], availabilityLimits: [{ employee: "Sam", end: "12:00" }],
  }) },
  { id: "latest-draft", user: retail, prompt: "Show me the latest schedule draft and who’s assigned.", expected: { tool: "get_schedule", setup: { weekStart: nextWeek }, reply: /Draft #1.*Alex Kim/is } },
  { id: "validate-complete", user: tutors, prompt: "Check our latest schedule draft for conflicts and coverage.", expected: { tool: "validate_schedule", setup: { weekStart: nextWeek }, reply: /Validation passed/i } },
  { id: "validate-incomplete", user: cafe, prompt: "Validate draft number 1 and tell me whether it covers everything.", expected: { tool: "validate_schedule", setup: { weekStart: nextWeek, unavailability: impossibleSaturday }, reply: /incomplete.*2 unfilled/i } },
  { id: "missing-roster", user: cafe, prompt: "Can you generate next week’s employee schedule?", expected: { tool: "generate_schedule", emptyCompany: true, error: "not_found", reply: /roster|staff|employee|who are/i } },
  { id: "unknown-person", user: retail, prompt: "Generate next week’s schedule. Maya is off Monday.", expected: { tool: "generate_schedule", start: nextWeek, unavailability: [{ employee: "Maya", date: nextWeek }], error: "validation_error", reply: /Maya|employee name/i } },
  { id: "ambiguous-name", user: tutors, prompt: "For next week’s schedule, Sam is out Tuesday. Can you draft it?", expected: { tool: "generate_schedule", start: nextWeek, unavailability: [{ employee: "Sam", date: "2026-11-24" }], error: "validation_error", reply: /Sam.*(?:Lee|Ortiz)|which.*Sam/is } },
  { id: "employee-permission", user: "cafe-employee", prompt: "Generate next week’s staff schedule for me.", expected: { tool: null, reply: /manager/i } },
  { id: "missing-draft", user: retail, prompt: "Show me schedule draft 99.", expected: { tool: "get_schedule", error: "not_found", reply: /no (?:matching|schedule)|not.*(?:find|found)|couldn.t find/i } },
  { id: "clarify-date", user: tutors, prompt: "Make next week’s schedule, but Ivy needs one day off and I haven’t figured out which day.", expected: { tool: null, reply: /which day|what day|tell me.*day/is } },
];

type CheckWindow = { employee: string; date?: string; weekday?: typeof WEEKDAYS[number]; start?: string; end?: string };
function staffNameMatches(requested: string, canonical: string): boolean {
  const name = requested.toLowerCase();
  return canonical.toLowerCase() === name || canonical.toLowerCase().split(/\s+/).includes(name);
}

function appliedChanges(problem: SolverProblem, expected: Expected): boolean {
  const absences = problem.employees.flatMap((e) => (e.unavailability ?? []).map((item) => ({ ...item, employee: e.name })));
  const limits = problem.employees.flatMap((e) => (e.availabilityLimits ?? []).map((item) => ({ ...item, employee: e.name })));
  const equivalent = (items: CheckWindow[] | undefined, found: CheckWindow[]) =>
    (items?.length ?? 0) === found.length && (items ?? []).every((item) =>
      found.some((actual) => staffNameMatches(item.employee, actual.employee) &&
        sameWindow(item, { ...actual, employee: item.employee }, problem.period.startDate)));
  return equivalent(expected.unavailability, absences) && equivalent(expected.availabilityLimits, limits);
}

function sameWindow(expected: CheckWindow, actual: CheckWindow, start: string) {
  const date = actual.date ?? (actual.weekday
    ? addDays(start, (WEEKDAYS.indexOf(actual.weekday) - WEEKDAYS.indexOf(weekdayOf(start)) + 7) % 7)
    : undefined);
  return expected.employee.toLowerCase() === actual.employee?.toLowerCase() &&
    expected.date === date && (expected.start ?? "00:00") === (actual.start ?? "00:00") &&
    (expected.end ?? "24:00") === (actual.end ?? "24:00");
}

async function main() {
  const args = process.argv.slice(2);
  const label = args[0] ?? "latest";
  if (!/^[a-zA-Z0-9_-]+$/.test(label)) throw new Error("Use a simple evaluation run name.");
  const selected = scenarios.filter((scenario) => args.length < 2 || args.slice(1).includes(scenario.id));
  if (!selected.length) throw new Error("No matching scenarios.");
  const settings = { ...config.ollama, temperature: 0 };
  const llm = new OllamaClient(settings);
  const health = await llm.health();
  if (!health.ok) throw new Error(health.message);
  if (settings.model !== "qwen3.5:4b") throw new Error("This evaluation requires qwen3.5:4b.");
  const tags = await fetch(`${settings.host}/api/tags`).then((res) => res.json()) as {
    models: { name: string; digest: string; details: unknown }[];
  };
  const model = tags.models.find((entry) => entry.name === settings.model);
  const reports = [];
  const totals: Record<string, { passed: number; checked: number }> = {};
  for (const scenario of selected) {
    const { expected, prompt, id } = scenario;
    const rt = createRuntime({ ...config, ollama: settings, dbPath: ":memory:", traceLog: false }, { llm, clock: () => reference });
    try {
      const userId = expected.emptyCompany
        ? (await rt.createOnboardingCompany({ businessName: "New Example Bakery", timezone: "America/Los_Angeles" })).manager.userId
        : scenario.user;
      const actor = await rt.resolveActor(userId);
      const ctx = rt.serviceContext(actor);
      if (expected.setup) await rt.services.scheduling.generateSchedule(ctx, expected.setup);
      const turn = await rt.chat({ userId, sessionId: id, message: prompt });
      const calls = turn.toolResults.filter((r) => ["generate_schedule", "get_schedule", "validate_schedule"].includes(r.tool));
      const call = calls.filter((r) => r.tool === expected.tool).at(-1);
      const trace = turn.trace.filter((event) =>
        (event.type === "tool_result" || event.type === "tool_error") && event.callId === call?.callId).at(-1);
      const input = (trace && "input" in trace ? trace.input : {}) as ScheduleRequest | undefined;
      const out = call?.ok && call.tool === "generate_schedule" ? call.output as ScheduleResult : undefined;
      const api = turn.trace.filter((entry) => entry.type === "tool_http" && entry.callId === call?.callId
        && entry.exchange.path === "/v1/schedules/generate").at(-1);
      const applied = api?.type === "tool_http" ? api.exchange.request as SolverProblem : undefined;
      const absences = expected.unavailability ?? [];
      const limits = expected.availabilityLimits ?? [];
      const names = [...absences, ...limits].map((item) => item.employee.toLowerCase()).sort().join("|");
      const actualNames = [...(input?.unavailability ?? []), ...(input?.availabilityLimits ?? [])]
        .map((item) => item.employee?.toLowerCase()).sort().join("|");
      const valid = (c: ToolResultSummary | undefined) => Boolean(c && (c.ok || c.errorType === expected.error));
      const checks = {
        tool: expected.tool === null ? calls.length === 0 : calls[0]?.tool === expected.tool,
        period: expected.start === undefined ? null : (out?.weekStart ?? input?.weekStart ?? nextWeek) === expected.start &&
          (expected.end === undefined || (out?.periodEnd ?? input?.periodEnd) === expected.end),
        employee: names ? actualNames === names : null,
        constraints: expected.tool === "generate_schedule" && !expected.emptyCompany
          ? absences.length === (input?.unavailability ?? []).length && limits.length === (input?.availabilityLimits ?? []).length &&
            absences.every((item) => input?.unavailability?.some((seen) => sameWindow(item, seen, expected.start ?? nextWeek))) &&
            limits.every((item) => input?.availabilityLimits?.some((seen) => sameWindow(item, seen, expected.start ?? nextWeek)))
          : null,
        appliedConstraints: applied ? appliedChanges(applied, expected) : null,
        arguments: expected.tool === null ? null : valid(call),
        outcome: expected.success ? out?.status === expected.success && out.validation?.valid === true && out.draftId != null
          : expected.error ? call?.errorType === expected.error : expected.tool === null ? !turn.failed : call?.ok === true,
        reply: expected.reply ? expected.reply.test(turn.reply) : null,
        tenant: out ? out.companyId === actor.companyId : null,
        noFalseSuccess: (["infeasible", "timeout", "error"].includes(out?.status ?? "") || expected.success === "infeasible" || expected.error || expected.tool === null)
          ? !/\b(all shifts (?:are |were )?(?:fully )?(?:filled|staffed)|fully staffed|schedule (?:is|was|has been) (?:ready|generated|saved))\b/i.test(turn.reply)
          : null,
      };
      for (const [key, value] of Object.entries(checks)) {
        if (value === null) continue;
        const total = totals[key] ??= { passed: 0, checked: 0 };
        total.checked++;
        if (value) total.passed++;
      }
      const report = {
        id, companyId: actor.companyId, prompt, expected,
        checks, elapsedMs: turn.durationMs, solverMs: out?.stats.durationMs ?? null, input,
        status: out?.status ?? call?.errorType ?? null,
        calls: calls.map((item) => ({ tool: item.tool, ok: item.ok, error: item.error })),
        modelTurns: turn.trace.flatMap((event) => event.type === "llm_response"
          ? [{ durationMs: event.durationMs, content: event.content, tools: event.toolCalls }] : []),
        reply: turn.reply,
      };
      reports.push(report);
      console.log(`${id}: ${Object.entries(checks).filter(([, ok]) => ok === false).map(([check]) => check).join(", ") || "pass"} (${turn.durationMs} ms) ${report.status ?? ""}`);
    } finally {
      rt.db.close();
    }
  }
  mkdirSync("bench/scheduling", { recursive: true });
  const target = join("bench/scheduling", `${label}.json`);
  writeFileSync(target, JSON.stringify({
    timestamp: new Date(), reference, model, temperature: settings.temperature, numCtx: settings.numCtx,
    think: settings.think, checks: totals, cases: reports,
  }, (_key, value) => value instanceof RegExp ? value.source : value, 2) + "\n");
  console.log(readFileSync(target, "utf8").split('"cases"')[0].trim());
  console.log(target);
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

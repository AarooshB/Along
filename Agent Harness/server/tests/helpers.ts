import { resolve } from "node:path";
import { createRuntime, type RuntimeOverrides } from "../src/bootstrap";
import { config, type AppConfig } from "../src/config";
import type { Actor, Employee, ScheduleResult, ServiceContext, Shift } from "../src/contracts";
import type { ChatMessage, LLMClient, LLMRequest, ToolContext } from "../src/harness/types";
import { loadCompanySeeds } from "../src/local/seeds";
import { FixtureSearchProvider } from "../src/external/providers";
import { CRUNCH_WEB_CORPUS, CRUNCH_WEB_PAGES, fixtureFetch, fixtureLookup } from "../src/external/fixtures/crunchTutorWeb";
import { toMinutes, weekdayOf } from "../src/util/dates";

/**
 * Wednesday 2026-11-18 18:00 UTC = 10:00 Los Angeles (café), 12:00 Chicago (tutoring),
 * 13:00 New York (retail). "Tomorrow" is Thursday 2026-11-19; next week starts Monday 2026-11-23.
 */
export const FIXED_NOW = new Date("2026-11-18T18:00:00Z");
export const NEXT_MONDAY = "2026-11-23";
export const TOMORROW = "2026-11-19";

export const COMPANIES = {
  tutoring: "brightpath-tutoring",
  cafe: "harbor-lane-cafe",
  retail: "maple-main-goods",
  crunch: "crunch-tutor",
} as const;

export const USERS = {
  tutoringManager: "tutoring-manager",
  tutoringEmployee: "tutoring-employee",
  cafeManager: "cafe-manager",
  cafeEmployee: "cafe-employee",
  retailManager: "retail-manager",
  retailEmployee: "retail-employee",
  crunchManager: "crunch-manager",
  crunchEmployee: "crunch-employee",
} as const;

export const SEEDS = loadCompanySeeds(resolve("server/data/companies"));
export const seedOf = (companyId: string) => SEEDS.find((s) => s.profile.companyId === companyId)!;

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...config,
    dbPath: ":memory:",
    scheduling: { ...config.scheduling, baseUrl: process.env.TEST_SCHEDULING_URL ?? config.scheduling.baseUrl, apiKey: undefined },
    traceLog: false,
    llmRetries: 1,
    profileContextMode: "full",
    companiesDir: resolve("server/data/companies"),
    adapters: { ...config.adapters, action: "mock", memory: "mock" },
    // Tests never touch the real web: web tools register only with a fixture provider (RuntimeOverrides.external).
    external: {
      ...config.external,
      disabledTools: [],
      search: { ...config.external.search, enabled: false, provider: "none" },
      fetch: { ...config.external.fetch, enabled: false },
    },
    ...overrides,
  };
}

export function testRuntime(
  llm: LLMClient,
  overrides: Omit<RuntimeOverrides, "llm"> & { config?: Partial<AppConfig> } = {},
) {
  const { config: cfg, ...rest } = overrides;
  // Every suite runs with the optional web tools registered over the offline fixture web,
  // so existing flows are tested with them present (no network is ever used).
  const external = rest.external ?? {
    searchProvider: new FixtureSearchProvider(CRUNCH_WEB_CORPUS),
    fetchImpl: fixtureFetch(CRUNCH_WEB_PAGES),
    lookup: fixtureLookup,
    forceWeb: true,
  };
  return createRuntime(testConfig(cfg), { llm, clock: () => FIXED_NOW, ...rest, external });
}

export type TestRuntime = ReturnType<typeof testRuntime>;

/** Tool context for a direct or agent call as a given testing identity. */
export async function toolCtx(
  rt: TestRuntime,
  userId: string,
  opts: { source?: "agent" | "direct"; userMessage?: string; lastAssistantMessage?: string; prior?: string[] } = {},
): Promise<ToolContext> {
  const actor = await rt.resolveActor(userId);
  const source = opts.source ?? (opts.userMessage !== undefined ? "agent" : "direct");
  return {
    sessionId: "test",
    now: FIXED_NOW,
    actor,
    source,
    ...(opts.userMessage !== undefined
      ? {
          conversation: {
            userMessage: opts.userMessage,
            lastAssistantMessage: opts.lastAssistantMessage,
            priorUserMessages: opts.prior ?? [],
          },
        }
      : {}),
  };
}

export async function svcCtx(rt: TestRuntime, userId: string): Promise<ServiceContext> {
  return rt.serviceContext(await rt.resolveActor(userId));
}

export function actorFor(companyId: string, role: "manager" | "employee" = "manager", employeeId?: string): Actor {
  return { userId: `${companyId}-${role}`, companyId, role, displayName: `${role} of ${companyId}`, employeeId };
}

export const lastTool = (req: LLMRequest) =>
  [...req.messages].reverse().find((m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool")!;

export const systemPrompt = (req: LLMRequest) => req.messages.find((m) => m.role === "system")!.content;

/**
 * Independent checker for every hard scheduling constraint (including roles).
 * Returns a list of violations (empty = valid). Deliberately does not reuse solver internals.
 */
export function findViolations(employees: Employee[], shifts: Shift[], result: ScheduleResult): string[] {
  const v: string[] = [];
  const byId = new Map(employees.map((e) => [e.id, e]));
  const shiftById = new Map(shifts.map((s) => [s.id, s]));
  const worked = new Map<string, { date: string; start: number; end: number; id: string }[]>();
  const has = (e: Employee, role: string) =>
    [e.role ?? "", ...(e.qualifiedRoles ?? [])].some((r) => r.toLowerCase() === role.toLowerCase());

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
    // Roles: a fully staffed shift must contain enough qualified people for every requirement
    // (checked as a bipartite matching via simple augmenting paths).
    if (a.employeeIds.length === s.requiredEmployees && s.requiredRoles?.length) {
      const slots = s.requiredRoles.flatMap((r) => Array(r.count).fill(r.role) as string[]);
      const people = a.employeeIds.map((id) => byId.get(id)!).filter(Boolean);
      const matchOf = new Array<number>(people.length).fill(-1);
      const tryAssign = (slot: number, seen: Set<number>): boolean => {
        for (let p = 0; p < people.length; p++) {
          if (seen.has(p) || !has(people[p], slots[slot])) continue;
          seen.add(p);
          if (matchOf[p] === -1 || tryAssign(matchOf[p], seen)) {
            matchOf[p] = slot;
            return true;
          }
        }
        return false;
      };
      for (let slot = 0; slot < slots.length; slot++) {
        if (!tryAssign(slot, new Set())) v.push(`${s.id} lacks required role ${slots[slot]}`);
      }
    }
    for (const eid of a.employeeIds) {
      const e = byId.get(eid);
      if (!e) {
        v.push(`unknown employee ${eid}`);
        continue;
      }
      const day = weekdayOf(s.date);
      const ok = e.availability.some((w) => w.day === day && toMinutes(w.start) <= start && toMinutes(w.end) >= end);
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

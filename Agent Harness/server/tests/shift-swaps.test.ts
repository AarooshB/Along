import { afterEach, describe, expect, it, vi } from "vitest";
import { SchedulingApi } from "../src/adapters/scheduling";
import { config } from "../src/config";
import type { Employee, ScheduleRequest, ServiceContext, Shift } from "../src/contracts";
import { scheduleResultSchema } from "../src/contracts/schedulingSchemas";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import type { DraftSource } from "../src/local/scheduler/draftStore";
import type { CompanySeed } from "../src/local/seeds";
import { handleShiftSwap, parseShiftSwap } from "../src/scheduling/swaps";
import { COMPANIES, FIXED_NOW, NEXT_MONDAY, seedOf, testRuntime, type TestRuntime } from "./helpers";

const mon = NEXT_MONDAY, tue = "2026-11-24", wed = "2026-11-25";
const manager: ServiceContext = { companyId: "salon", actor: { userId: "manager", role: "manager" } };
const staff: ServiceContext = { ...manager, actor: { userId: "lead", role: "employee", level: "lead" } };
const crossDay = "swap Maya Monday and Lucas Tuesday";
const sameDay = "swap Maya and Lucas on Wednesday";
const pair = parseShiftSwap(crossDay)!;
const hours = { start: "07:00", end: "20:00" };
const availability: Employee["availability"] = [
  { day: "monday", ...hours }, { day: "tuesday", ...hours }, { day: "wednesday", ...hours },
];
const maya: Employee = {
  id: "stylist-1", name: "Maya Patel", role: "Stylist", maxHours: 4, availability, preferredShifts: [availability[0]],
};
const lucas: Employee = {
  ...maya, id: "stylist-2", name: "Lucas Brown", preferredShifts: [availability[1]],
};
const shifts: Shift[] = [
  { id: "open", date: mon, start: "09:00", end: "11:00", requiredEmployees: 1, requiredRoles: [{ role: "Stylist", count: 1 }] },
  { id: "close", date: tue, start: "14:00", end: "17:00", requiredEmployees: 1 },
];
const request: ScheduleRequest = {
  weekStart: mon, periodEnd: wed, shifts, saveDraft: true,
  availabilityLimits: [{ employee: "Maya", start: "08:00" }],
  unavailability: [{ employee: "Lucas", date: wed, start: "18:00", end: "19:00" }],
  preferences: [{ employee: "Lucas", kind: "avoids", date: mon }],
};
let rt: TestRuntime;
let now: Date;
let nonce = 0;
function setup(overrides: Partial<CompanySeed> = {}, policy = {}) {
  now = FIXED_NOW;
  rt = testRuntime(new MockLLMClient([]), {
    clock: () => now,
    config: {
      business: { ...config.business, companyPolicies: JSON.stringify({ salon: policy }) },
      imessage: { ...config.imessage, contactsOnly: false, contacts: "", wakeWord: "along" },
    },
    companySeeds: [{
      profile: { ...seedOf(COMPANIES.cafe).profile, companyId: manager.companyId },
      testUsers: [{ ...manager.actor, displayName: "Manager" }], employees: [maya, lucas],
      contacts: [{ phone: "+12125550101", userId: manager.actor.userId }, { phone: "+12125550102", employeeId: maya.id }],
      shiftTemplates: [], schedulingConstraints: { minRestMinutes: 30, maxConsecutiveDays: 5 },
      ...overrides,
    }],
  });
  return rt.services.scheduling;
}
afterEach(() => {
  vi.restoreAllMocks();
  rt?.db.close();
});
function source(id: number): DraftSource {
  const row = rt.db.prepare("SELECT request_json FROM schedule_drafts WHERE company_id = ? AND id = ?")
    .get(manager.companyId, id) as { request_json: string };
  return JSON.parse(row.request_json);
}
const swap = (text: string, ctx: ServiceContext = manager, key = String(++nonce)) =>
  handleShiftSwap({ scheduling: rt.services.scheduling, ctx: { ...ctx, idempotencyKey: key }, text });

describe("explicit staff shift swaps", () => {
  it("lets only an authorized manager DM start the swap and replays a retried message once", async () => {
    const service = setup();
    await service.generateSchedule(manager, request);
    const send = (messageId: string, sender: string, group = false) => rt.imessage.handle({
      sender, text: group ? "@Along " + crossDay : crossDay,
      conversationId: group ? "staff" : sender, chatType: group ? "group" : "dm", messageId,
    });
    expect((await send("a", "+12125550101", true)).reply).toContain("direct message");
    expect((await send("b", "+12125550102")).reply).toContain("manager");
    expect(await service.listDrafts(manager)).toHaveLength(1);
    const reply = await send("c", "+12125550101");
    expect(reply.reply).toContain("Saved draft #2");
    expect((await send("c", "+12125550101")).reply).toBe(reply.reply);
    expect(await service.listDrafts(manager)).toHaveLength(2);
  });

  it.each(["Weds", "Thur"])("routes %s to the same swap parser as a full weekday", async day => {
    const service = setup();
    const swap = vi.spyOn(service, "swapShifts").mockRejectedValue(new Error("no draft"));
    await rt.imessage.handle({ sender: "+12125550101", conversationId: "dm", messageId: "short",
      text: `swap Maya and Lucas on ${day}` });
    expect(swap).toHaveBeenCalledWith(expect.anything(), parseShiftSwap(`swap Maya and Lucas on ${day}`));
  });

  it.each(["Would you please", "Hey, can you", "Hi, could you pls"])(
    "keeps both employees and dates in a polite manager DM beginning with %s", async (prefix) => {
      const service = setup();
      await service.generateSchedule(manager, request);
      const answer = await rt.imessage.handle({
        sender: "+12125550101", conversationId: "dm", messageId: "polite", text: `${prefix} ${crossDay}?`,
      });
      expect(answer.reply).toContain("Saved draft #2");
      expect((await service.getDraft(manager))?.result.assignments.map(a => a.employeeIds)).toEqual([[lucas.id], [maya.id]]);
    });

  it.each([{ deniedTools: ["get_schedule"] }, { requireApproval: ["generate_schedule"] }, { deniedTools: ["validate_schedule"] }])
    ("honors the operator policy %j for the deterministic shortcut", async (policy) => {
      const service = setup({}, policy);
      await service.generateSchedule(manager, request);
      const reply = await rt.imessage.handle({
        sender: "+12125550101", text: crossDay, conversationId: "dm", messageId: "denied",
      });
      expect(reply.reply).toContain("separate review");
      expect(await service.listDrafts(manager)).toHaveLength(1);
    });

  it("accepts both explicit forms, leaving tentative, quoted and unrelated texts untouched", () => {
    expect(pair).toEqual([{ employee: "Maya", day: "monday" }, { employee: "Lucas", day: "tuesday" }]);
    expect(parseShiftSwap(sameDay)).toEqual([{ employee: "Maya", day: "wednesday" }, { employee: "Lucas", day: "wednesday" }]);
    expect(parseShiftSwap("Can you please trade shifts for Maya Patel on Mon with Lucas Brown Tue?"))
      .toEqual([{ employee: "Maya Patel", day: "monday" }, { employee: "Lucas Brown", day: "tuesday" }]);
    for (const text of [
      "Could Maya and Lucas swap?", "remind me to swap Maya and Lucas on Wednesday", "they said swap Maya and Lucas on Wednesday",
      "swap Maya and Lucas", "swap Maya and Lucas on Wednesday if they agree", "swap projector ticket #2",
      "don't swap Maya and Lucas on Wednesday", "swap Maya and Lucas on Wednesday and send it", "swap Maya and Lucas\non Wednesday",
      "Hey, can you ask Maya and Lucas to swap on Wednesday?", "Would you please not swap Maya and Lucas on Wednesday?",
      "Hi, please swap Maya and Lucas on Wednesday if they agree",
    ]) expect(parseShiftSwap(text), text).toBeUndefined();
  });

  it("revalidates only the two changed assignments, retains constraints and persists an isolated new draft", async () => {
    const service = setup({ employees: [maya, lucas, {
      id: "cashier", name: "Kim Li", maxHours: 4, role: "Cashier", availability: [availability[2]],
    }] });
    const original = await service.generateSchedule(manager, { ...request, shifts: [...shifts, {
      id: "counter", date: wed, start: "15:00", end: "17:00", requiredEmployees: 1, requiredRoles: [{ role: "Cashier", count: 1 }],
    }] });
    expect(original.assignments.map(s => s.employeeIds)).toEqual([[maya.id], [lucas.id], ["cashier"]]);
    const before = source(1);
    const exchanges: string[] = [];
    const answer = await swap(crossDay, { ...manager, traceHttp: e => exchanges.push(e.path) });
    expect(answer?.reply).toContain("Saved draft #2");
    expect(answer?.reply).toContain("Maya Patel takes 2026-11-24 14:00–17:00");
    expect(answer?.reply).toContain("Lucas Brown takes 2026-11-23 09:00–11:00");
    expect(answer?.reply).toContain("Nothing was published");
    expect(exchanges).toEqual(["/v1/schedules/validate"]);
    const changed = source(2);
    expect(source(1)).toEqual(before);
    expect(changed.request).toEqual(before.request);
    expect(changed.problem).toEqual(before.problem);
    expect(changed.problem.constraints).toEqual({ minRestMinutes: 30, maxConsecutiveDays: 5 });
    expect(changed.swap).toEqual({ parentDraftId: 1, requestedBy: manager.actor.userId });
    expect(changed.assignments).toEqual(before.assignments.map(a => ({
      ...a, employeeId: a.shiftId === "open" ? lucas.id : a.shiftId === "close" ? maya.id : a.employeeId,
    })));
    const latest = (await service.getDraft(manager))!.result;
    expect(scheduleResultSchema.safeParse(latest).success).toBe(true);
    expect(latest.assignments.map(a => a.employeeIds)).toEqual([[lucas.id], [maya.id], ["cashier"]]);
    expect(latest.hoursByEmployee.find(e => e.employeeId === maya.id)?.hours).toBe(3);
    expect(latest.hoursByEmployee.find(e => e.employeeId === lucas.id)?.hours).toBe(2);
    expect(latest.optimization).toBeNull();
    expect(latest.stats).toMatchObject({ nodesExplored: 0, searchComplete: false });
    expect((await service.validateDraft(manager, 2)).validation).toEqual(latest.validation);
    expect((await service.getDraft(manager, 1))!.result).toEqual(original);
  });

  it("coalesces an in-flight duplicate and later retries without swapping the employees back", async () => {
    const service = setup();
    const original = await service.generateSchedule(manager, { ...request, shifts: shifts.map(s => ({ ...s, date: wed })) });
    const results = await Promise.all(Array.from({ length: 4 }, () => swap(sameDay, manager, "same")));
    expect(new Set(results.map(r => r?.reply)).size).toBe(1);
    expect(results[0]?.reply).toContain("Saved draft #2");
    expect(await swap(sameDay, manager, "same")).toEqual(results[0]);
    expect((await service.getDraft(manager))?.result.assignments.map(s => s.employeeIds))
      .toEqual(original.assignments.map(s => s.employeeIds).reverse());
    await expect(service.swapShifts!({ ...manager, idempotencyKey: "same" }, pair)).rejects.toMatchObject({ code: "conflict" });
    expect(await service.listDrafts(manager)).toHaveLength(2);
  });

  it("blocks employee, cross-company, unsupported adapter and invalid direct service calls", async () => {
    const service = setup();
    expect((await swap(crossDay))?.reply).toContain("no saved schedule");
    await service.generateSchedule(manager, request);
    expect((await swap(crossDay, staff))?.reply).toContain("Only a manager");
    await expect(service.swapShifts!(staff, pair)).rejects.toMatchObject({ code: "permission_denied" });
    expect((await swap(crossDay, { ...manager, companyId: "elsewhere" }))?.reply).toContain("no saved schedule");
    await expect(service.swapShifts!(manager, [{ employee: "Maya", day: "2026-02-31" }, pair[1]]))
      .rejects.toMatchObject({ code: "invalid_input" });
    const unsupported = Object.create(service, { swapShifts: { value: undefined } });
    const result = await handleShiftSwap({ scheduling: unsupported, ctx: manager, text: crossDay });
    expect(result?.reply).toContain("doesn’t support");
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });

  it("requires exact names, dates in the draft, two different people and two different shifts", async () => {
    const service = setup({ employees: [maya, lucas, { ...maya, id: "other", name: "Maya Green", availability: [] }] });
    await service.generateSchedule(manager, requestWithoutPreferences());
    expect((await swap(crossDay))?.reply).toContain("More than one person");
    expect((await swap("swap Jo Monday and Lucas Tuesday"))?.reply).toContain("couldn’t match");
    expect((await swap("swap Maya Patel Friday and Lucas Tuesday"))?.reply).toContain("dates in the latest draft");
    expect((await swap("swap Maya Patel and Lucas on Wednesday"))?.reply).toContain("no matching shift");
    expect((await swap("swap Maya Patel Monday and Maya Patel Monday"))?.reply).toContain("different employees");
    await service.generateSchedule(manager, { ...requestWithoutPreferences(), shifts: [
      { ...shifts[0], date: wed, requiredEmployees: 2 },
    ] });
    expect((await swap("swap Maya Patel and Lucas on Wednesday"))?.reply).toContain("same shift");
    expect(await service.listDrafts(manager)).toHaveLength(2);
  });

  it("requires ISO dates when a weekday repeats, then accepts an unambiguous explicit request", async () => {
    const service = setup();
    await service.generateSchedule(manager, { ...request, periodEnd: "2026-12-03" });
    expect((await swap(crossDay))?.reply).toContain("more than one monday");
    expect((await swap("swap Maya 2026-11-23 at 09:00 and Lucas 2026-11-24 at 14:00"))?.reply).toContain("Saved draft #2");
  });

  it("resolves relative dates by the company's calendar even across UTC midnight", async () => {
    const service = setup();
    await service.generateSchedule(manager, request);
    now = new Date("2026-11-23T04:00:00Z"); // Sunday 8pm in Los Angeles.
    expect((await swap("swap Maya tomorrow and Lucas next Tuesday"))?.reply).toContain("Saved draft #2");
  });

  it("asks for a start time when someone has multiple matching shifts", async () => {
    const service = setup({ employees: [
      { ...maya, maxHours: 5, availability: [availability[0]] },
      { ...lucas, maxHours: 5, availability: [availability[1]] },
    ] });
    await service.generateSchedule(manager, { ...request, shifts: [
      ...shifts, { ...shifts[0], id: "lunch", start: "12:00", end: "13:00" },
    ] });
    expect((await swap(crossDay))?.reply).toContain("multiple shifts");
    expect((await swap("swap Maya Monday at 09:00 and Lucas Tuesday"))?.reply).toContain("staff availability");
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });

  it.each([
    ["availability limit", { availabilityLimits: [{ employee: maya.name, end: "12:00" }] }, "availability restriction"],
    ["one-off absence", { unavailability: [{ employee: maya.name, date: tue }] }, "staff availability"],
    ["qualification", { shifts: [{ ...shifts[0], requiredSkills: ["Color"] }, shifts[1]] }, "missing role or skill"],
  ] satisfies [string, Partial<ScheduleRequest>, string][])("rejects a validator failure for %s without saving", async (_reason, patch, description) => {
    const service = setup({ employees: [{ ...maya, skills: ["Color"] }, lucas] });
    const initial = await service.generateSchedule(manager, { ...request, ...patch });
    expect(initial.feasible).toBe(true);
    const answer = await swap(crossDay);
    expect(answer?.reply).toContain(description);
    expect(answer?.reply).toContain("No new draft saved");
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });

  it.each([
    ["the weekly hours limit", { maxHours: 2 }],
    ["approved time off", { approvedTimeOff: [{ date: tue }] }],
  ] satisfies [string, Partial<Employee>][])("checks the roster for %s", async (reason, patch) => {
    const service = setup({ employees: [{ ...maya, ...patch }, lucas] });
    expect((await service.generateSchedule(manager, request)).feasible).toBe(true);
    expect((await swap(crossDay))?.reply).toContain(reason);
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });

  it.each([
    ["overlapping shifts", tue, "13:30", "14:15"],
    ["insufficient time between shifts", tue, "13:00", "13:50"],
    ["consecutive workdays", wed, "15:00", "16:00"],
  ])("catches %s involving a third unchanged assignment", async (reason, date, start, end) => {
    const service = setup({
      employees: [{ ...maya, skills: ["Color"] }, lucas],
      schedulingConstraints: { minRestMinutes: 30, maxConsecutiveDays: date === wed ? 1 : 5 },
    });
    const extra = { id: "extra", date, start, end, requiredEmployees: 1, requiredSkills: ["Color"] };
    expect((await service.generateSchedule(manager, { ...request, shifts: [...shifts, extra] })).feasible).toBe(true);
    expect((await swap(crossDay))?.reply).toContain(reason);
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });

  it("requires a fresh snapshot after a time-off approval, time zone change or past start", async () => {
    const service = setup();
    await service.generateSchedule(manager, request);
    rt.local!.directory.approveTimeOff(manager.companyId, maya.id, tue, manager.actor.userId, now);
    expect((await swap(crossDay))?.reply).toContain("availability or scheduling rules changed");
    rt.local!.directory.revokeTimeOff(manager.companyId, maya.id, tue);
    await rt.services.companyProfile.updateCompanyProfile(manager, { timezone: "Asia/Singapore" });
    expect((await swap(crossDay))?.reply).toContain("scheduling rules changed");
    now = new Date("2026-11-23T17:00:00Z");
    expect((await swap(crossDay))?.reply).toContain("future");
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });

  it("does not supersede a newer draft created while the validator was running", async () => {
    const service = setup();
    await service.generateSchedule(manager, request);
    const validate = SchedulingApi.prototype.validate;
    vi.spyOn(SchedulingApi.prototype, "validate").mockImplementationOnce(async function (this: SchedulingApi, ...args) {
      const answer = await validate.call(this, ...args);
      await service.generateSchedule(manager, request);
      return answer;
    });
    expect((await swap(crossDay))?.reply).toContain("changed during validation");
    expect((await service.listDrafts(manager)).map(d => d.id)).toEqual([2, 1]);
    expect(source(2).swap).toBeUndefined();
  });

  it("fails closed on unavailable validation, inconsistent hours and stale starts at commit", async () => {
    const service = setup();
    const original = await service.generateSchedule(manager, request);
    const validate = SchedulingApi.prototype.validate;
    const api = vi.spyOn(SchedulingApi.prototype, "validate");
    api.mockRejectedValueOnce(new Error("test-only failure details"));
    expect((await swap(crossDay))?.reply).toContain("couldn’t verify");
    api.mockResolvedValueOnce({ companyId: manager.companyId, period: { startDate: mon, endDate: wed }, validation: original.validation! });
    expect((await swap(crossDay))?.reply).toContain("couldn’t verify the new hours");
    api.mockImplementationOnce(async function (this: SchedulingApi, ...args) {
      const answer = await validate.call(this, ...args);
      now = new Date("2026-11-23T17:00:00Z");
      return answer;
    });
    expect((await swap(crossDay))?.reply).toContain("future");
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });

  it("refuses incomplete, custom-roster and legacy drafts", async () => {
    const service = setup();
    await service.generateSchedule(manager, { ...request, employees: [maya, lucas] });
    expect((await swap(crossDay))?.reply).toContain("company roster");
    const partial = await service.generateSchedule(manager, {
      ...request, unavailability: [maya, lucas].map(e => ({ employee: e.name, date: mon })),
    });
    expect(partial.draftStatus).toBe("incomplete");
    expect((await swap(crossDay))?.reply).toContain("complete, verified draft");
    await service.generateSchedule(manager, request);
    rt.db.prepare("UPDATE schedule_drafts SET request_json = '{}' WHERE company_id = ? AND id = 3").run(manager.companyId);
    expect((await swap(crossDay))?.reply).toContain("complete, verified draft");
    expect(await service.listDrafts(manager)).toHaveLength(3);
  });

  it("rejects a stored assignment snapshot that no longer matches what the manager sees", async () => {
    const service = setup();
    await service.generateSchedule(manager, request);
    const mismatch = source(1);
    for (const row of mismatch.assignments) row.employeeId = row.employeeId === maya.id ? lucas.id : maya.id;
    rt.db.prepare("UPDATE schedule_drafts SET request_json = ? WHERE company_id = ? AND id = 1")
      .run(JSON.stringify(mismatch), manager.companyId);
    expect((await swap("swap Maya Tuesday and Lucas Monday"))?.reply).toContain("snapshot");
    expect(await service.listDrafts(manager)).toHaveLength(1);
  });
});

function requestWithoutPreferences(): ScheduleRequest {
  return { weekStart: mon, periodEnd: wed, shifts, saveDraft: true };
}

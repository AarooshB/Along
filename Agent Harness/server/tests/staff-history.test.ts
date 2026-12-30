/** Saved availability regressions. All senders, messages and times are fictional. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteStaffTextStore, type StaffTextInput } from "../src/channels/staffTexts";
import { openDatabase } from "../src/local/db";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { runIntake, type IntakeContext } from "../src/scheduling/intake";
import { reviewAvailabilityUpdates } from "../src/scheduling/intake/staffHistory";
import { addDays } from "../src/util/dates";
import type { ScheduleFromStaffTextsOutput } from "../src/tools/scheduleFromStaffTextsTool";
import { COMPANIES, FIXED_NOW, NEXT_MONDAY, testRuntime, toolCtx, USERS, type TestRuntime } from "./helpers";

let rt: TestRuntime;
let nextId = 0;
const company = COMPANIES.cafe;
const recent = "2026-11-18T17:00:00Z";
const old = "2025-03-04T18:00:00Z";
const sam = { employeeId: "cafe-4", speaker: "Sam Okafor" };
const priya = { employeeId: "cafe-3", speaker: "Priya Patel" };
const save = (text: string, sentAt = recent, fields: Partial<StaffTextInput> = {}, companyId: string = company) =>
  rt.staffTexts.record(companyId, {
    channel: "imessage", conversationId: "cafe-team", messageId: `staff-${++nextId}`, chatType: "group",
    ...priya, text, sentAt, ...fields,
  });
const schedule = async (weekStart = NEXT_MONDAY, periodEnd?: string) => {
  const result = await rt.registry.execute("schedule_from_staff_texts", { weekStart, periodEnd }, await toolCtx(rt, USERS.cafeManager));
  if (!result.ok) throw new Error(result.message);
  return result.output as ScheduleFromStaffTextsOutput;
};
const absent = async (weekStart?: string, periodEnd?: string) =>
  ((await schedule(weekStart, periodEnd)).intake.request.unavailability ?? []).map((c) => `${c.employee} ${c.date}`).sort();

beforeEach(() => {
  rt = testRuntime(new MockLLMClient([]), { config: { scheduleIntake: { useModel: false } }, memoryAutoConsolidate: false });
});
afterEach(() => rt.db.close());

describe("Saved availability regressions", () => {
  // Inspect the actual generated request without solving the same fictional week many times.
  beforeEach(() => {
    vi.spyOn(rt.services.scheduling, "generateSchedule").mockResolvedValue({
      status: "feasible", feasible: true, message: "Test draft", assignments: [], totalHours: 0, requiredHours: 0,
      hoursByEmployee: [], unfilledShifts: [], stats: { employees: 6, shifts: 0, slots: 0, nodesExplored: 0, searchComplete: true, durationMs: 0 },
    });
  });

  it("uses a standing limit after 20 months, plus explicit leave submitted months in advance", async () => {
    save("I can't work Fridays", old);
    save("I am away 2026-11-24", "2026-02-11T18:00:00Z", sam);
    expect(await absent()).toEqual(["Priya Patel 2026-11-27", "Sam Okafor 2026-11-24"]);
  });

  it("checks staff beyond the dashboard window without truncating active evidence", async () => {
    save("I can't work Friday", "2026-11-18T12:00Z");
    rt.db.transaction(() => {
      for (let i = 0; i < 650; i++) save("I can't work Monday", recent, sam);
    })();
    expect(rt.staffTexts.list(company)).toHaveLength(200);
    const { intake, staffTexts } = await schedule();
    expect(staffTexts.count).toBeLessThanOrEqual(500);
    expect(staffTexts.count + staffTexts.omitted).toBe(651);
    expect(intake.constraints.filter((c) => c.status === "apply")).toHaveLength(2);
    expect(intake.request.unavailability).toContainEqual({ employee: "Priya Patel", date: "2026-11-27" });
    for (const c of intake.constraints) expect(intake.messages[c.messageIndex].text).toContain(c.evidence);
  });

  it("honors a single-date exception and then resumes the weekly restriction", async () => {
    save("I can't work Fridays", old);
    save("Actually I can work next Friday");
    expect(await absent(NEXT_MONDAY, "2026-12-06")).toEqual(["Priya Patel 2026-12-04"]);
    expect(await absent("2026-11-30")).toEqual(["Priya Patel 2026-12-04"]);
  });

  it("respects a changed limit, older provider redeliveries and a different person's day", async () => {
    save("I can only work Fridays after 4pm", "2026-10-03T00:00:00Z");
    save("Actually I can only work Fridays after 5pm", "2026-11-12T01:00:00Z");
    save("I can only work Fridays after 2pm", "2026-10-31T18:00:00Z");
    save("I can work Fridays from now on", recent, sam);
    expect((await schedule()).intake.request.availabilityLimits).toEqual([
      { employee: "Priya Patel", date: "2026-11-27", start: "17:00" },
    ]);
  });

  it("excludes old bare weekdays, this Friday, expired ordinals, and future messages", async () => {
    save("I can't work Friday", "2026-11-04T18:00Z");
    save("I can't work Saturday", "2026-11-19T18:00Z");
    save("I can't work this Friday");
    save("I can't work the 27th", "2026-10-26T18:00Z");
    save("I can't work next Thursday", recent, sam);
    expect(await absent()).toEqual(["Sam Okafor 2026-11-26"]);
  });

  it("applies a bare weekday to one occurrence only, even in a month-long request", async () => {
    save("I can't work Friday");
    expect(await absent(NEXT_MONDAY, "2026-12-20")).toEqual(["Priya Patel 2026-11-27"]);
  });

  it("keeps an explicit leave date separate from a canceled recurring restriction", async () => {
    save("I can't work Fridays", old);
    save("I can't work 2026-11-27", "2026-09-02T14:00:00Z");
    save("I can work Fridays from now on");
    expect(await absent(NEXT_MONDAY, "2026-12-06")).toEqual(["Priya Patel 2026-11-27"]);
  });

  it.each(["I think I can work Friday", "Actually I can work Friday after 5pm", "I can work Friday if needed",
    "I can do Friday pickup", "I can make Friday's payroll deadline", "I can work Friday if the appointment is cancelled"])(
    "keeps a firm absence and asks for review on “%s”", async (update) => {
      save("I can't work Friday");
      save(update);
      const { intake } = await schedule();
      expect(intake.request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-27" }]);
      expect(intake.questions.map((q) => q.text).join(" ")).toContain(update);
    },
  );

  it("uses the original roster ID when the old name belongs to somebody else", async () => {
    save("I can't work Saturday", recent, { ...sam, speaker: priya.speaker });
    save("I can't work Friday", recent, { ...priya, employeeId: "former-employee" });
    expect(await absent()).toEqual(["Sam Okafor 2026-11-28"]);
  });

  it("does not authorize a claim about a coworker using a job title", async () => {
    save("Priya can't work Tuesday", recent, { employeeId: "cafe-1", speaker: "Maya Chen" });
    const { intake } = await schedule();
    expect(intake.request.unavailability).toBeUndefined();
    expect(intake.questions).toHaveLength(1);
  });

  it("captures a same-instant correction even if 201 coworkers' texts arrived since then", async () => {
    save("I can't work Friday");
    for (let i = 0; i < 201; i++) save("I can't work Monday", recent, sam);
    const outcome = await rt.imessage.handle({
      sender: "+13105550103", messageId: "fix", conversationId: "own-dm", text: "Actually I can work Friday after all", sentAt: recent,
    });
    expect(outcome.staffText?.recorded).toBe(true);
    expect(await absent()).toEqual(["Sam Okafor 2026-11-23"]);
  });

  it("keeps a dated correction delivered before the absence through the real gateway", async () => {
    const conversationId = "pri-dm", sender = "+13105550103";
    const result = await rt.imessage.handle({
      sender, conversationId, messageId: "new", sentAt: recent, text: "Actually I can work next Friday after all",
    });
    expect(result.staffText?.recorded).toBe(true);
    await rt.imessage.handle({
      sender, conversationId, messageId: "old", sentAt: "2026-11-17T15:00:00Z", text: "I can't work next Friday",
    });
    expect(await absent()).toEqual([]);
  });

  it("acknowledges an explicit date months ahead and applies it only in that requested week", async () => {
    const result = await rt.imessage.handle({
      sender: "+13105550103", conversationId: "own-dm", messageId: "later", sentAt: recent, text: "I can't work 2027-04-14",
    });
    expect(result.staffText?.constraints).toMatchObject([{ status: "apply" }]);
    expect(result.reply).toContain("Apr 14");
    await expect(absent()).rejects.toThrow(/No staff availability texts apply/);
    expect(await absent("2027-04-12")).toEqual(["Priya Patel 2027-04-14"]);
  });

  it("asks for a range instead of treating an unclear endpoint as the only day off", async () => {
    save("I'm away until next Friday");
    const { intake } = await schedule();
    expect(intake.request.unavailability).toBeUndefined();
    expect(intake.questions).toHaveLength(1);
  });

  it("keeps a large date expansion reviewable without blocking other people's memory or applying part of it", async () => {
    const text = "I can't work " + Array.from({ length: 19 }, (_, i) =>
      `${2027 + i}-01-01 through ${2027 + i}-01-31`).join(" and ");
    const result = await rt.imessage.handle({
      sender: "+13105550103", conversationId: "huge", messageId: "ranges", sentAt: recent, text,
    });
    expect(result.staffText).toMatchObject({ recorded: true, constraints: [], questions: [expect.stringContaining("smaller date range")] });
    await rt.imessage.handle({ sender: "+13105550104", conversationId: "other", messageId: "ordinary", sentAt: recent,
      text: "I can't work next Friday" });
    const memory = rt.memory!;
    expect((await memory.consolidate(company)).factsRejected).toBe(1);
    expect(memory.transcript.list(company, "huge")[0].text).toBe(text);
    expect(memory.store.getRecord(company, "person-cafe-4")?.facts[0].validUntil).toBe("2026-11-27");
    expect((await memory.consolidate(company)).messages).toBe(0);
    expect((await memory.rebuild(company)).factsRejected).toBe(1);
    const { intake } = await schedule("2027-01-04");
    expect(intake.questions).toHaveLength(1);
    expect(intake.request.unavailability).toBeUndefined();
  });

  it("records provider-local IDs in different channels and conversations only once each", () => {
    const id = { messageId: "8" };
    const first = save("I can't work Friday", recent, id);
    const otherRoom = save("I can't work Monday", recent, { ...sam, ...id, conversationId: "kiosk" });
    const otherProvider = save("I can't work Tuesday", recent, { ...sam, ...id, channel: "telegram" });
    expect([first, otherRoom, otherProvider].map((s) => s.duplicate)).toEqual([false, false, false]);
    expect(save("different delivery payload", recent, id)).toEqual({ ...first, duplicate: true });
    expect(rt.staffTexts.list(company)).toHaveLength(3);
  });

  it("resolves relative days in the sender's local company calendar", async () => {
    save("I can't work tomorrow", "2026-11-18T07:59:00Z"); // 11:59pm Nov 17 in Los Angeles
    save("I can't work tomorrow", "2026-11-18T08:01:00Z", sam);
    expect(await absent("2026-11-18", "2026-11-19")).toEqual(["Priya Patel 2026-11-18", "Sam Okafor 2026-11-19"]);
  });
});

it("uses the verified recurring rule in a solver draft and leaves the roster untouched", async () => {
  save("I can't work every Saturday", old);
  save("I can't work 2026-11-24", recent, sam, COMPANIES.tutoring);
  const roster = () => rt.local!.directory.roster(company)!.employees;
  const before = structuredClone(roster());
  const { intake, schedule: result } = await schedule();
  expect(intake.request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-28" }]);
  const shift = result.assignments.filter((a) => a.date === "2026-11-28");
  expect(shift.length).toBeGreaterThan(0);
  expect(shift.flatMap((a) => a.employeeNames)).not.toContain("Priya Patel");
  expect(roster()).toEqual(before);
});

it("keeps January Saturdays out of a real solver draft that crosses New Year", async () => {
  save("i wont be able to work saturdays in january");
  const { intake, schedule: draft } = await schedule("2026-12-21", "2027-01-03");
  expect(intake.request.unavailability).toEqual([{ employee: priya.speaker, date: "2027-01-02" }]);
  const saturday = draft.assignments.filter((a) => a.date === "2027-01-02");
  expect(saturday.length).toBeGreaterThan(0);
  expect(saturday.flatMap((a) => a.employeeNames)).not.toContain(priya.speaker);
});

it("captures a permanent correction to an old standing rule and never calls the model to read history", async () => {
  save("I can't work Fridays", old);
  const response = await rt.imessage.handle({
    sender: "+13105550103", messageId: "change", conversationId: "dm", text: "Actually I can work Fridays from now on", sentAt: recent,
  });
  expect(response.staffText?.recorded).toBe(true);
  expect((await schedule()).intake).toMatchObject({ model: { used: false, messagesSent: 0 } });
  const result = await schedule("2027-04-05");
  expect(result.intake.request.unavailability).toBeUndefined();
});

it("acknowledges positive Saturdays across the year boundary without creating a schedule limit", async () => {
  rt.db.close();
  const now = new Date("2026-12-27T18:00:00Z");
  rt = testRuntime(new MockLLMClient([]), { clock: () => now, memoryAutoConsolidate: false });
  save("I can't work Saturdays", old);
  save("I can't work 2027-01-02", "2026-10-27T15:00:00Z");
  const text = "im free on saturdays now";
  const result = await rt.imessage.handle({
    sender: "+13105550103", messageId: "positive", conversationId: "dm", text, sentAt: now.toISOString(),
  });
  expect(result.route).toBe("staff_text_ack");
  expect(result.staffText?.constraints).toEqual([{ status: "apply", description: "you're available on Saturdays" }]);
  expect(result.reply).toContain("you're available on Saturdays");
  const ctx = rt.serviceContext(await rt.resolveActor(USERS.cafeManager));
  const { intake } = await rt.intake.analyzeStaff(ctx, rt.staffTexts.history(company, now.toISOString()), {
    timezone: "America/Los_Angeles", now, period: { weekStart: "2026-12-28", periodEnd: "2027-01-10" },
  });
  expect(intake.request.unavailability).toEqual([{ employee: "Priya Patel", date: "2027-01-02" }]);
  expect(intake.request.availabilityLimits).toBeUndefined();
  expect(intake.questions).toHaveLength(0);
  await rt.memory!.consolidate(company);
  expect(rt.memory!.store.getRecord(company, "person-cafe-3")?.facts).toMatchObject([
    { kind: "availability", keys: ["saturday"], text },
  ]);
});

describe("Staff inbox dates and confirmation", () => {
  async function review(weekStart = NEXT_MONDAY, periodEnd = "2026-11-29") {
    const ctx = rt.serviceContext(await rt.resolveActor(USERS.cafeManager));
    return (await rt.intake.analyzeStaff(ctx, rt.staffTexts.history(company, FIXED_NOW.toISOString()), {
      timezone: "America/Los_Angeles", now: FIXED_NOW, period: { weekStart, periodEnd },
    })).intake;
  }

  it("acknowledges January Saturdays in a November DM without making a permanent rule", async () => {
    const text = "i wont be able to work saturdays in january";
    const result = await rt.imessage.handle({
      sender: "+13105550103", messageId: "january", conversationId: "dm", text, sentAt: recent,
    });
    expect(result.staffText?.constraints).toHaveLength(5);
    expect(result.staffText?.constraints.every((c) => c.status === "apply")).toBe(true);
    expect(result.reply).toContain("Jan 2");
    expect((await review()).request.unavailability).toBeUndefined();
    expect((await review("2026-12-21", "2027-01-17")).request.unavailability?.map((u) => u.date))
      .toEqual(["2027-01-02", "2027-01-09", "2027-01-16"]);
    expect((await review("2027-01-18", "2027-02-14")).request.unavailability?.map((u) => u.date))
      .toEqual(["2027-01-23", "2027-01-30"]);
    expect((await review("2028-01-01", "2028-01-28")).request.unavailability).toBeUndefined();
    await rt.memory!.consolidate(company);
    const facts = rt.memory!.store.getRecord(company, "person-cafe-3")?.facts ?? [];
    expect(facts.map((f) => f.validUntil).sort())
      .toEqual(["2027-01-02", "2027-01-09", "2027-01-16", "2027-01-23", "2027-01-30"]);
  });

  it("retains the month and a corrected day when reading two clauses in one DM", async () => {
    const text = "I can't work Saturdays in January, but I can work January 9";
    const out = await rt.imessage.handle({
      sender: "+13105550103", messageId: "two-clauses", conversationId: "dm", text, sentAt: recent,
    });
    expect(out.reply).toContain("Jan 2, 16, 23, 30");
    expect((await review("2027-01-01", "2027-01-28")).request.unavailability?.map((u) => u.date))
      .toEqual(["2027-01-02", "2027-01-16", "2027-01-23"]);
  });

  it("honors a precise correction and later lifts the monthly limit without touching dated or standing leave", async () => {
    save("I can't work Saturdays", old);
    save("I can't work 2027-01-16", "2026-10-01T15:00:00Z");
    save("I can't work Saturdays in January 2027");
    save("Actually I can work 2027-01-09");
    expect((await review("2027-01-01", "2027-01-28")).request.unavailability?.map((u) => u.date))
      .toEqual(["2027-01-02", "2027-01-16", "2027-01-23"]);
    save("Actually I can work every Saturday during January 2027");
    const lifted = await review("2027-01-11", "2027-02-07");
    expect(lifted.questions).toHaveLength(0);
    expect(lifted.request.unavailability?.map((u) => u.date)).toEqual(["2027-01-16", "2027-02-06"]);
  });

  it("resolves a prefixed month and window at send time, without crossing into December", async () => {
    save("In November, I can only work Fridays after 4pm");
    const current = await review("2026-11-13", "2026-12-10");
    expect(current.request.availabilityLimits).toEqual([
      { employee: priya.speaker, date: "2026-11-20", start: "16:00" },
      { employee: priya.speaker, date: "2026-11-27", start: "16:00" },
    ]);
    expect((await review("2027-11-01", "2027-11-28")).request.availabilityLimits).toBeUndefined();
  });

  it("keeps the other January Saturdays when a single monthly absence is corrected", async () => {
    save("I won't be able to work Saturdays in Jan");
    save("Actually I'm available on Jan 9");
    save("Maybe I'm free Saturdays in January");
    const january = await review("2027-01-01", "2027-01-28");
    expect(january.request.unavailability?.map((u) => u.date)).toEqual(["2027-01-02", "2027-01-16", "2027-01-23"]);
    expect(january.questions.length).toBeGreaterThan(0);
    expect((await review("2027-02-01", "2027-02-14")).request.unavailability).toBeUndefined();
  });

  it.each([
    "I can't work Saturday in January", "I can't work every other Saturday in January",
    "I can't work Saturdays in January and February", "I can't work Saturdays starting in January",
    "I can't work Saturdays in January except the 9th", "I can't work Saturdays in January and Sundays in February",
    "I can't work Saturdays January 2027", "I can't work Saturdays next month", "I can't work three Saturdays in January",
    "I can't work Saturdays in January on even weeks", "I can't work Saturdays and Sunday in January",
    "I won't be able to make monthly deliveries Saturdays in January", "I can't work on staff reports Saturdays in January",
    "I wont be able to work Saturdays in January at 6pm",
  ])("never invents a weekly rule for an unclear month or cadence: %s", async (text) => {
    save(text);
    for (const start of [NEXT_MONDAY, "2027-01-04", "2027-02-01"]) {
      expect((await review(start, addDays(start, 13))).request.unavailability).toBeUndefined();
    }
  });

  it("doesn't infer the wrong year from an abbreviated month or a comma", async () => {
    save("I can't work Saturdays in Jan. 2028");
    save("I can't work Saturdays in January, 2028", recent, sam);
    expect((await review("2027-01-01", "2027-01-07")).request.unavailability).toBeUndefined();
    expect((await review("2028-01-01", "2028-01-07")).request.unavailability).toEqual([
      { employee: priya.speaker, date: "2028-01-01" }, { employee: sam.speaker, date: "2028-01-01" },
    ]);
  });

  it("preserves monthly hours and multiple weekdays without spilling into adjacent weeks", async () => {
    save("I can only work Saturdays and Sundays in January until 4pm");
    expect((await review("2026-12-23", "2027-01-04")).request.availabilityLimits).toEqual([
      { employee: priya.speaker, date: "2027-01-02", end: "16:00" },
      { employee: priya.speaker, date: "2027-01-03", end: "16:00" },
    ]);
  });

  it("keeps the original company-local send date when January turns to February", async () => {
    save("I can't work Saturdays in January", "2026-02-01T07:59:00Z");
    save("I can't work Saturdays in January", "2026-02-01T08:01:00Z", sam);
    expect((await review("2026-01-28", "2026-02-09")).request.unavailability)
      .toEqual([{ employee: priya.speaker, date: "2026-01-31" }]);
    expect((await review("2027-01-01", "2027-01-07")).request.unavailability)
      .toEqual([{ employee: sam.speaker, date: "2027-01-02" }]);
  });

  it("keeps month bounds in pasted history and rejects a model's attempt to widen them", async () => {
    const ctx: IntakeContext = {
      period: { weekStart: "2027-01-25", periodEnd: "2027-02-07" },
      mode: "group_thread", roster: rt.local!.directory.roster(company)!.employees, managerEmployeeIds: [],
      actorName: "", timezone: "America/Los_Angeles", now: FIXED_NOW,
    };
    const messages = [{ speaker: priya.speaker, text: "I can't work Saturdays in January. My hours changed.", sentAt: recent }];
    const result = await runIntake({ mode: "group_thread", messages }, ctx, async () => [
      { employeeRef: "self", messageIndex: 0, origin: "model", evidence: "Saturdays", weekday: "saturday", kind: "unavailable" },
      { employeeRef: "self", messageIndex: 0, origin: "model", evidence: "Saturdays", date: "2027-02-06", kind: "unavailable" },
    ]);
    expect(result.model.used).toBe(true);
    expect(result.request.unavailability).toEqual([{ employee: priya.speaker, date: "2027-01-30" }]);
    expect(result.constraints.filter((c) => c.status === "rejected" && c.origin === "model")).toHaveLength(2);
    const later = await runIntake({ mode: "group_thread", messages }, {
      ...ctx, period: { weekStart: "2028-01-01", periodEnd: "2028-01-28" },
    });
    expect(later.request.unavailability).toBeUndefined();
  });

  it("summarizes only surviving dates and tentative hours without private reasons or another sender", () => {
    save("I can't work Saturdays in January because of private lessons");
    save("Actually I can work January 9");
    save("I can only work Tuesdays after 4 because of childcare");
    save("I can't work Sundays in January", recent, sam);
    const employee = rt.local!.directory.roster(company)!.employees.find((e) => e.id === priya.employeeId)!;
    const lines = reviewAvailabilityUpdates(rt.staffTexts.history(company, FIXED_NOW.toISOString()), employee, {
      companyId: company, now: FIXED_NOW, timezone: "America/Los_Angeles",
    }).join("\n");
    expect(lines).toMatch(/Saturdays in January 2027.*Jan 2, 16, 23, 30/);
    expect(lines).toMatch(/confirm.*after 4 on tuesdays/i);
    expect(lines).not.toMatch(/private|childcare|lessons|sundays|Priya|Sam|manager confirmation.*4pm/i);
  });

  it("checks a distant monthly change against the old weekly restriction in the draft and the private lookup", async () => {
    save("I can't work Saturdays", old);
    save("I can work this Saturday now");
    save("I can only work Saturdays in January after 2pm");
    const january = await review("2027-01-01", "2027-01-07");
    expect(january.request.unavailability).toEqual([{ employee: priya.speaker, date: "2027-01-02" }]);
    expect(january.questions).toHaveLength(1);
    const employee = rt.local!.directory.roster(company)!.employees.find((e) => e.id === priya.employeeId)!;
    const lines = reviewAvailabilityUpdates(rt.staffTexts.history(company, FIXED_NOW.toISOString()), employee, {
      companyId: company, now: FIXED_NOW, timezone: "America/Los_Angeles",
    });
    expect(lines).toContain("Unavailable on Sat Nov 28");
    expect(lines.join("\n")).toMatch(/confirm.*2pm.*Saturdays in January 2027.*Jan 2, 9, 16, 23, 30/i);
    expect(lines.join("\n")).not.toContain("Sat Nov 21");
  });

  it("reveals the underlying weekly hours when an absence is withdrawn", async () => {
    save("I can only work Saturdays after 4pm", old);
    save("I can't work Saturdays in January");
    save("Actually I can work Saturdays in January");
    const january = await review("2027-01-01", "2027-01-07");
    expect(january.request.unavailability).toBeUndefined();
    expect(january.request.availabilityLimits).toEqual([{ employee: priya.speaker, date: "2027-01-02", start: "16:00" }]);
  });

  it("reports the dates of a possible monthly release without quoting the reason", () => {
    save("I can't work Saturdays", old);
    save("I think I can work Saturdays in January if my treatment ends");
    const employee = rt.local!.directory.roster(company)!.employees.find((e) => e.id === priya.employeeId)!;
    const lines = reviewAvailabilityUpdates(rt.staffTexts.history(company, FIXED_NOW.toISOString()), employee, {
      companyId: company, now: FIXED_NOW, timezone: "America/Los_Angeles",
    }).join("\n");
    expect(lines).toMatch(/confirm.*change.*Saturdays in January 2027.*Jan 2, 9, 16, 23, 30/i);
    expect(lines).not.toContain("treatment");
  });

  it("describes firm weekend availability and a separate limit from the same text", async () => {
    const text = "I'm available on weekends but I can't work on Tuesdays";
    const result = await rt.imessage.handle({
      sender: "+13105550103", messageId: "weekends", conversationId: "dm", text, sentAt: recent,
    });
    expect(result.staffText?.constraints.map((c) => c.description)).toEqual([
      "you're unavailable Tuesday", "you're available on Saturdays", "you're available on Sundays",
    ]);
    expect((await review()).request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-24" }]);
  });

  it.each(["I'm free on Saturdays if needed", "I think I'm available on Saturdays", "I can do Saturday pickups",
    "I'm free Saturdays after 2pm", "I'm free on Saturdays for now"])(
    "doesn't call a qualified or partial update a firm recurring release: %s", async (text) => {
      save("I can't work Saturdays", old);
      const result = await rt.imessage.handle({
        sender: "+13105550103", messageId: "limited", conversationId: "dm", text, sentAt: recent,
      });
      expect(result.reply).not.toContain("you're available on Saturdays");
      expect((await review()).request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-28" }]);
    },
  );

  it("moves only one explicitly corrected absence in the same conversation", async () => {
    save("I can't work Friday");
    save("Actually I can't work Saturday instead");
    save("I can't work Tuesday", recent, sam);
    save("Actually I can't work Wednesday instead", recent, { ...sam, conversationId: "private" });
    expect((await review()).request.unavailability).toEqual([
      { employee: "Priya Patel", date: "2026-11-28" },
      { employee: "Sam Okafor", date: "2026-11-24" },
      { employee: "Sam Okafor", date: "2026-11-25" },
    ]);
  });

  it("keeps the original day on a tentative change", async () => {
    save("I can't work Friday");
    save("Actually I might not be able to work Saturday instead");
    const result = await review();
    expect(result.request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-27" }]);
    expect(result.questions).toHaveLength(1);
  });

  it("keeps one compact daily limit when a separate weekly absence is withdrawn", async () => {
    save("I can only work mornings", old);
    save("I can't work Fridays", old);
    save("I can work Fridays now");
    const result = await review(NEXT_MONDAY, "2026-12-20");
    expect(result.request.availabilityLimits).toEqual([{ employee: "Priya Patel", end: "12:00" }]);
    expect(result.request.unavailability).toBeUndefined();
    expect(result.constraints).toHaveLength(1);
  });

  it("expands daily limits only when needed to preserve a dated exception", async () => {
    save("I can only work mornings", old);
    save("I can't work 2026-11-27");
    const result = await review();
    expect(result.request.availabilityLimits).toHaveLength(6);
    expect(result.request.availabilityLimits?.map((c) => c.date)).not.toContain("2026-11-27");
    expect(result.request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-27" }]);
  });

  it("treats unqualified hours, alternating days and unclear expiry as requests for confirmation", async () => {
    save("I can't work every other Friday");
    save("I can only work Wednesdays after 4");
    save("I can't work on Mondays through 2026-12-30");
    const result = await review();
    expect(result.request.unavailability).toBeUndefined();
    expect(result.request.availabilityLimits).toBeUndefined();
    expect(result.questions).toHaveLength(3);
  });

  it.each(["4 p.m.", "4pm", "16:00"])("keeps an unambiguous recurring cutoff stated as %s", async (time) => {
    save(`I can only work until ${time} on Fridays.`, old);
    expect((await review()).request.availabilityLimits).toEqual([
      { employee: "Priya Patel", date: "2026-11-27", end: "16:00" },
    ]);
  });

  it("expands a dated range and removes the one corrected date", async () => {
    save("I am away 2026-11-24 through 2026-11-27", old);
    save("Actually I am available on 2026-11-26");
    expect((await review()).request.unavailability?.map((u) => u.date)).toEqual(["2026-11-24", "2026-11-25", "2026-11-27"]);
  });

  it("doesn't apply or repeat a prior month's or prior year's leave", async () => {
    save("I am away November 27", "2025-11-12T00:00:00Z");
    save("I am away the 26th", "2026-10-15T12:00:00Z");
    save("I can't work this week", "2026-11-10T14:00:00Z");
    save("I'm off next Thursday", recent, sam);
    expect((await review()).request.unavailability).toEqual([{ employee: "Sam Okafor", date: "2026-11-26" }]);
  });

  it("asks before dropping a limited time window on a generic change", async () => {
    save("I can't work Fridays after 2pm", old);
    save("Actually I can work Fridays now");
    const result = await review();
    expect(result.request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-27", start: "14:00" }]);
    expect(result.questions).toHaveLength(1);
  });

  it("limits review work without silently losing active staff evidence", async () => {
    save("I can't work Fridays", old);
    for (let i = 0; i < 25; i++) save(`I might not be able to work day${i}. ${"x".repeat(3_100)}`);
    await expect(review()).rejects.toThrow(/too many staff updates/);
  });

  it("protects manager-only review even if invoked without the registry", async () => {
    const employee = rt.serviceContext(await rt.resolveActor(USERS.cafeEmployee));
    await expect(rt.intake.analyzeStaff(employee, [], { now: FIXED_NOW, timezone: "UTC",
      period: { weekStart: NEXT_MONDAY, periodEnd: "2026-11-29" } })).rejects.toMatchObject({ code: "permission_denied" });
  });
});

const january = "I can't work Saturdays in January";
const task = "add a task for me to fix the printer";
it.each([
  { text: `${january}, and ${task}`, parts: [january], capture: true },
  { text: `${january}, and ${task}`, parts: ["I can't work Saturdays"], capture: true },
  { text: `${task} on Friday, and ${january}`, parts: ["I can't work Saturdays", january], capture: true },
  { text: `${january} ${task}`, parts: ["I can't work Saturdays"], capture: false },
])(
  "preserves a separate task and accepts only a complete statement in $text ($parts)", async ({ text, parts, capture }) => {
    rt.db.close();
    const llm = new MockLLMClient([]);
    const shared = { person: "me", answer: "none", due: "", change: "none" } as const;
    rt = testRuntime(llm, { memoryAutoConsolidate: false, interpreter: { interpret: async () => ({
      topic: "schedule", acts: [
        ...parts.map((part) => ({ ...shared, intent: "availability" as const, text: part, task: "" })),
        { ...shared, intent: "create_task", text: "", task: "fix the printer" },
      ],
    }) } });
    const out = await rt.imessage.handle({ sender: "+13105550404", messageId: "task-mix", chatType: "dm",
      conversationId: "dm-404", text });
    if (capture) {
      expect(out.reply).toMatch(/Saturdays in January 2027.*Jan 2, 9, 16, 23, 30/i);
      expect(out.reply?.match(/Saturdays in January/g)).toHaveLength(1);
    } else expect(out.reply).toMatch(/availability in a separate text/);
    expect(out.reply).toMatch(/fix the printer/i);
    expect(rt.staffTexts.list(COMPANIES.crunch).map((r) => r.text)).toEqual(capture ? [january] : []);
    expect(rt.db.prepare("SELECT id FROM tickets").all()).toHaveLength(1);
    expect(llm.callCount).toBe(0);
  },
);

it("answers the scripted week-2 x19 and x20 messages with the same bounded dates, offline", async () => {
  rt.db.close();
  const llm = new MockLLMClient([]);
  rt = testRuntime(llm, { memoryAutoConsolidate: false, interpreter: { interpret: async () => ({
    topic: "schedule", acts: [{ intent: "other", person: "", text: "", answer: "none", task: "", change: "none", due: "" }],
  }) } });
  const jordan = await rt.imessage.handle({ sender: "+13105550404", messageId: "x19", chatType: "dm",
    conversationId: "dm-404", text: "i wont be able to work saturdays in january" });
  const manager = await rt.imessage.handle({ sender: "+13105550401", messageId: "x20", chatType: "dm",
    conversationId: "dm-401", text: "what has jordan said about his availability" });
  for (const out of [jordan, manager]) {
    expect(out.reply).toMatch(/unavailable.*Saturdays in January 2027.*Jan 2, 9, 16, 23, 30/i);
    expect(out.reply).not.toMatch(/every Saturday|manager confirmation/i);
  }
  expect(llm.callCount).toBe(0);
});

it("uses the standing rule in a private manager lookup while excluding a corrected occurrence", async () => {
  rt.db.close();
  rt = testRuntime(new MockLLMClient([]), { interpreter: { interpret: async () => ({
    topic: "schedule", acts: [{ intent: "other", person: "", text: "", answer: "none", task: "", change: "none", due: "" }],
  }) } });
  save("I can't work Fridays", old);
  save("I can work this Friday now", "2026-11-18T11:00:00Z");
  for (let i = 0; i < 210; i++) save("I can't work Mondays", recent, sam);
  const response = await rt.imessage.handle({ sender: "+13105550101", messageId: "private", chatType: "dm",
    conversationId: "manager", text: "when can Priya work" });
  expect(response.reply).toContain("Fri Nov 27");
  expect(response.reply).not.toContain("Fri Nov 20");
  expect(response.reply).not.toContain("Sam");
});

it("upgrades a legacy on-disk inbox, preserving IDs, chronology and audience across two restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "along-test-availability-"));
  const filename = join(dir, "inbox.db");
  let db = new Database(filename);
  try {
    db.exec(`CREATE TABLE staff_texts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id TEXT NOT NULL, channel TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
      employee_id TEXT NOT NULL, speaker TEXT NOT NULL, text TEXT NOT NULL,
      sent_at TEXT NOT NULL, received_at TEXT NOT NULL, chat_type TEXT NOT NULL,
      UNIQUE (company_id, channel, message_id)
    );
    CREATE INDEX staff_texts_company ON staff_texts (company_id, sent_at);`);
    const insert = db.prepare("INSERT INTO staff_texts VALUES (?, ?, 'imessage', 'lobby', ?, ?, ?, ?, ?, ?, 'group')");
    insert.run(21, company, "1", priya.employeeId, priya.speaker, "I can't work Fridays", old, old);
    insert.run(25, "other-company", "1", priya.employeeId, priya.speaker, "I'm away Mondays", old, old);
    db.close();

    db = openDatabase(filename);
    const inbox = new SqliteStaffTextStore(db, () => FIXED_NOW);
    expect([...inbox.history(company, old, priya.employeeId)]).toHaveLength(1);
    expect([...inbox.history(company, recent, sam.employeeId)]).toHaveLength(0);
    const later = inbox.record(company, {
      channel: "imessage", conversationId: "other", messageId: "1", ...sam, chatType: "dm",
      text: "I am away next Thursday", sentAt: recent,
    });
    expect(later.duplicate).toBe(false);
    expect(later.text.id).toBeGreaterThan(25);
    db.close();

    db = openDatabase(filename);
    const restored = new SqliteStaffTextStore(db, () => FIXED_NOW);
    const texts = [...restored.history(company, FIXED_NOW.toISOString())];
    expect(texts.map((t) => t.id)).toEqual([21, later.text.id]);
    expect([...restored.history(company, FIXED_NOW.toISOString(), priya.employeeId)]).toEqual([texts[0]]);
    expect(restored.record(company, later.text).duplicate).toBe(true);
    const { intake } = await rt.intake.analyzeStaff(rt.serviceContext(await rt.resolveActor(USERS.cafeManager)), texts, {
      timezone: "America/Los_Angeles", now: FIXED_NOW, period: { weekStart: NEXT_MONDAY, periodEnd: "2026-11-29" },
    });
    expect(intake.request.unavailability).toEqual([
      { employee: "Priya Patel", date: "2026-11-27" }, { employee: "Sam Okafor", date: "2026-11-26" },
    ]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

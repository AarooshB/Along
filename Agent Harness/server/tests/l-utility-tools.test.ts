import { describe, expect, it } from "vitest";
import type { CompanyProfile } from "../src/contracts";
import { ToolRegistry } from "../src/harness/toolRegistry";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { createCalculatorTool } from "../src/tools/calculatorTool";
import { createDateTimeTool } from "../src/tools/dateTimeTool";
import { CalcError, evaluate, extractExpression } from "../src/utility/calculator";
import {
  addToDate,
  businessDaysBetween,
  businessHoursStatus,
  diffDays,
  durationBetween,
  resolveRelativeDate,
} from "../src/utility/dateTime";
import { COMPANIES, FIXED_NOW, USERS, seedOf, svcCtx, testRuntime, toolCtx } from "./helpers";

const calc = (e: string) => evaluate(e);
const fails = (e: string) => {
  try {
    evaluate(e);
  } catch (err) {
    expect(err).toBeInstanceOf(CalcError);
    return (err as Error).message;
  }
  throw new Error(`expected "${e}" to fail`);
};

describe("calculator engine", () => {
  it("respects precedence, associativity and unary minus", () => {
    expect(calc("2 + 3 * 4").value).toBe(14);
    expect(calc("(2 + 3) * 4").value).toBe(20);
    expect(calc("2^3^2").value).toBe(512);
    expect(calc("-2^2").value).toBe(-4);
    expect(calc("2^-1").value).toBe(0.5);
    expect(calc("10 - 4 - 3").value).toBe(3);
    expect(calc("100 / 10 / 2").value).toBe(5);
    expect(calc("--3").value).toBe(3);
    expect(calc("2 ** 10").value).toBe(1024);
  });

  it("reads thousands separators, $, decimals, scientific and x/×/÷", () => {
    expect(calc("1,200.50 + 1").value).toBeCloseTo(1201.5);
    expect(calc("1.5e3").value).toBe(1500);
    expect(calc(".5 * 4").value).toBe(2);
    expect(calc("12 x 45").value).toBe(540);
    expect(calc("12 × 3 ÷ 4").value).toBe(9);
    const m = calc("$1,234.5 * 2");
    expect(m.value).toBe(2469);
    expect(m.formatted).toBe("$2,469.00");
    expect(calc("$100 + $34.5").formatted).toBe("$134.50");
  });

  it("formats with 10 significant digits and thousands separators", () => {
    expect(calc("0.1 + 0.2").formatted).toBe("0.3");
    expect(calc("1234567.891").formatted).toBe("1,234,567.891");
    expect(calc("1/3").formatted).toBe("0.3333333333");
  });

  it("applies percent conventions", () => {
    expect(calc("15%").formatted).toBe("15%");
    expect(calc("15% of 4200").value).toBe(630);
    expect(calc("15% of 4,200").value).toBe(630);
    expect(calc("15 percent of 4200").value).toBe(630);
    expect(calc("4200 + 15%").value).toBeCloseTo(4830);
    expect(calc("4200 - 10%").value).toBeCloseTo(3780);
    expect(calc("200 * 15%").value).toBeCloseTo(30);
    expect(calc("20% of $350").formatted).toBe("$70.00");
    for (const q of ["what percent is 30 of 120", "30 is what percent of 120", "what percent of 120 is 30"]) {
      const r = calc(q);
      expect(r.value).toBe(25);
      expect(r.formatted).toBe("25%");
    }
    expect(calc("percent change from 80 to 100").formatted).toBe("25%");
    expect(calc("% change 80 to 100").value).toBe(25);
    expect(calc("percent change from 100 to 80").value).toBe(-20);
  });

  it("evaluates math functions", () => {
    expect(calc("round(2.345, 2)").value).toBe(2.35);
    expect(calc("round(7.5)").value).toBe(8);
    expect(calc("floor(2.9) + ceil(2.1) + abs(-1)").value).toBe(6);
    expect(calc("sqrt(144)").value).toBe(12);
    expect(calc("min(4, 2, 8)").value).toBe(2);
    expect(calc("max(1,200)").value).toBe(200); // comma inside a call separates arguments
    expect(calc("avg(1,2,3,4)").value).toBe(2.5);
    expect(calc("mean(2, 4)").value).toBe(3);
    expect(calc("sum(1, 2, 3)").value).toBe(6);
    expect(fails("sqrt(-1)")).toMatch(/negative/);
    expect(fails("sqrt(1, 2)")).toMatch(/argument/);
  });

  it("computes financial formulas against known values", () => {
    expect(calc("pmt(0.05/12, 36, 20000)").value).toBeCloseTo(599.42, 2);
    expect(calc("pmt(5%/12, 36, 20000)").formatted).toBe("599.42");
    expect(calc("pmt(0, 10, 1000)").value).toBe(100);
    expect(calc("compound(1000, 5%, 10)").value).toBeCloseTo(1628.89, 2);
    expect(calc("compound(1000, 0.05, 10, 12)").value).toBeCloseTo(1647.01, 2);
    expect(calc("compound(1000, 5, 10)").value).toBeCloseTo(1628.89, 2); // bare 5 read as 5%
    expect(calc("fv(5%/12, 120, 100)").value).toBeCloseTo(15528.23, 2);
    expect(calc("pv(0.05/12, 36, 599.42)").value).toBeCloseTo(20000, 0);
    expect(calc("margin(60, 100)").formatted).toBe("40%");
    expect(calc("markup(60, 30%)").value).toBeCloseTo(78);
    expect(calc("markup($60, 0.3)").formatted).toBe("$78.00");
  });

  it("converts units", () => {
    expect(calc("5 mi to km").value).toBeCloseTo(8.04672, 6);
    expect(calc("5 miles in km").normalized).toBe("5 mi to km");
    expect(calc("12 in to cm").value).toBeCloseTo(30.48, 6);
    expect(calc("6 ft in in").value).toBeCloseTo(72, 6);
    expect(calc("5 kg to lb").value).toBeCloseTo(11.0231, 4);
    expect(calc("16 oz to g").value).toBeCloseTo(453.59, 2);
    expect(calc("1 gal to l").value).toBeCloseTo(3.7854, 4);
    expect(calc("2 cups to ml").value).toBeCloseTo(473.18, 2);
    expect(calc("8 fl oz to ml").value).toBeCloseTo(236.59, 2);
    expect(calc("3 hours in minutes").value).toBe(180);
    expect(calc("2 weeks to days").value).toBe(14);
    expect(calc("100 f to c").value).toBeCloseTo(37.7778, 4);
    expect(calc("0 c to f").formatted).toBe("32 °F");
    expect(calc("300 k to c").value).toBeCloseTo(26.85, 6);
    expect(calc("100 degrees fahrenheit to celsius").value).toBeCloseTo(37.7778, 4);
    expect(calc("100 sq ft to sqm").value).toBeCloseTo(9.2903, 4);
    expect(calc("1 gb in mb").value).toBe(1000);
    expect(calc("(2 + 3) mi to km").value).toBeCloseTo(8.04672, 6);
    expect(fails("5 kg to km")).toMatch(/Cannot convert/);
  });

  it("guards against code, bad input and huge results", () => {
    for (const bad of ["constructor", "__proto__", "process.exit()", "1;2", "this", "globalThis", "require('fs')", "x => 1"]) {
      fails(bad);
    }
    expect(fails("constructor")).toBe("Unknown value 'constructor'. Use numbers only; ask the user for missing numbers.");
    expect(fails("process.exit()")).toMatch(/Unknown value 'process'/);
    expect(fails("15% of revenue")).toMatch(/Unknown value 'revenue'/);
    expect(fails("1/0")).toBe("Division by zero");
    expect(fails("10 / (5 - 5)")).toBe("Division by zero");
    expect(fails("10^100")).toMatch(/too large/);
    expect(fails("2^2^2^2^2")).toMatch(/too large/);
    expect(fails("1e400")).toMatch(/too large/);
    expect(fails(`${"(".repeat(40)}1${")".repeat(40)}`)).toMatch(/nested too deeply/);
    expect(fails("1+".repeat(150) + "1")).toMatch(/too long/);
    expect(fails("1".repeat(301))).toMatch(/too long/);
    expect(fails("")).toMatch(/Empty/);
    expect(fails("(1 + 2")).toMatch(/Missing '\)'/);
    expect(fails("round")).toMatch(/parentheses/);
  });

  it("extracts only self-contained numeric calculations from sentences", () => {
    expect(extractExpression("what is 15% of 4,200?")).toBe("15% of 4,200");
    expect(extractExpression("how much is 12 * 45 + 30")).toBe("12 * 45 + 30");
    expect(extractExpression("convert 5 miles to km")).toBe("5 mi to km");
    expect(extractExpression("Quick question: what's 20% of $350?")).toBe("20% of $350");
    expect(extractExpression("what's 100/4")).toBe("100/4");
    for (const neg of [
      "15% of our monthly revenue",
      "what is 15% of our monthly revenue?",
      "what time is it",
      "schedule 3 tutors on Saturday",
      "what is 2026-11-20 minus 3",
      "close ticket 3",
      "what is ticket 3 + 1",
      "how many days until 11/27",
      "what is 5",
      "what's 3 hours at $50/hour",
      "",
    ]) {
      expect(extractExpression(neg), neg).toBeUndefined();
    }
  });
});

const TODAY = "2026-11-18"; // Wednesday
const r = (p: string) => resolveRelativeDate(p, TODAY)?.date;

describe("date engine", () => {
  it("resolves relative phrases from Wednesday 2026-11-18", () => {
    expect(r("today")).toBe("2026-11-18");
    expect(r("tomorrow")).toBe("2026-11-19");
    expect(r("yesterday")).toBe("2026-11-17");
    expect(r("day after tomorrow")).toBe("2026-11-20");
    expect(r("friday")).toBe("2026-11-20");
    expect(r("Friday?")).toBe("2026-11-20");
    expect(r("coming friday")).toBe("2026-11-20");
    expect(r("wednesday")).toBe("2026-11-25"); // today excluded
    expect(r("next friday")).toBe("2026-11-27");
    expect(r("friday next week")).toBe("2026-11-27");
    expect(r("next week")).toBe("2026-11-23");
    expect(r("next monday")).toBe("2026-11-23");
    expect(r("this friday")).toBe("2026-11-20");
    expect(r("this monday")).toBe("2026-11-16");
    expect(resolveRelativeDate("this monday", TODAY)?.explanation).toMatch(/past/);
    expect(r("last friday")).toBe("2026-11-13");
    expect(r("in 2 weeks")).toBe("2026-12-02");
    expect(r("in three days")).toBe("2026-11-21");
    expect(r("in a month")).toBe("2026-12-18");
    expect(r("3 days ago")).toBe("2026-11-15");
    expect(r("2 weeks ago")).toBe("2026-11-04");
    expect(r("3 days after friday")).toBe("2026-11-23");
    expect(r("2 days before 2026-12-01")).toBe("2026-11-29");
    expect(r("10 days from today")).toBe("2026-11-28");
    expect(r("end of month")).toBe("2026-11-30");
    expect(r("end of the month")).toBe("2026-11-30");
    expect(r("start of next month")).toBe("2026-12-01");
    expect(r("next month")).toBe("2026-12-01");
    expect(r("2026-11-20")).toBe("2026-11-20");
    expect(r("11/27")).toBe("2026-11-27");
    expect(r("11/27/2026")).toBe("2026-11-27");
    expect(r("Nov 27")).toBe("2026-11-27");
    expect(r("Dec 25")).toBe("2026-12-25");
    expect(r("November 27, 2026")).toBe("2026-11-27");
    expect(r("27th November")).toBe("2026-11-27");
    expect(r("Jan 5")).toBe("2027-01-05"); // next occurrence
    expect(r("Nov 18")).toBe("2026-11-18"); // today counts
    expect(r("Friday, Nov 27")).toBe("2026-11-27");
    expect(resolveRelativeDate("Thursday Nov 27", TODAY)?.explanation).toMatch(/Friday, not a Thursday/);
  });

  it("returns undefined for things that are not dates", () => {
    for (const p of ["sometime", "2026-02-30", "13/45", "the meeting", "", "ticket 3", "friday-ish"]) {
      expect(resolveRelativeDate(p, TODAY), p).toBeUndefined();
    }
  });

  it("adds, diffs and counts business days", () => {
    expect(addToDate("2026-01-31", { months: 1 })).toBe("2026-02-28");
    expect(addToDate("2028-01-31", { months: 1 })).toBe("2028-02-29");
    expect(addToDate("2026-11-18", { weeks: 2, days: 1 })).toBe("2026-12-03");
    expect(addToDate("2026-11-18", { days: -18 })).toBe("2026-10-31");
    expect(diffDays("2026-11-18", "2026-12-25")).toBe(37);
    expect(diffDays("2026-11-18", "2026-11-11")).toBe(-7);
    const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday"] as const;
    expect(businessDaysBetween("2026-11-18", "2026-11-20", [...weekdays])).toBe(2);
    expect(businessDaysBetween("2026-11-18", "2026-11-25", [...weekdays])).toBe(5);
    expect(businessDaysBetween("2026-11-25", "2026-11-18", [...weekdays])).toBe(-5);
  });

  it("measures durations", () => {
    expect(durationBetween("09:00", "11:30")).toEqual({ minutes: 150, hours: 2.5, text: "2h 30m" });
    expect(durationBetween("22:00", "02:00").text).toBe("4h");
    expect(durationBetween("2026-11-18T10:00:00Z", "2026-11-18T10:45:00Z").text).toBe("45m");
  });

  it("knows Crunch Tutor is closed at 10:00 Wednesday and opens at 15:00", () => {
    const crunch = seedOf(COMPANIES.crunch).profile as CompanyProfile;
    const s = businessHoursStatus(crunch, FIXED_NOW); // 10:00 Los Angeles
    expect(s.date).toBe("2026-11-18");
    expect(s.time).toBe("10:00");
    expect(s.open).toBe(false);
    expect(s.todayHours).toBe("15:00-21:00");
    expect(s.nextOpen).toEqual({ date: "2026-11-18", time: "15:00" });

    const during = businessHoursStatus(crunch, new Date("2026-11-18T23:30:00Z")); // 15:30 LA
    expect(during.open).toBe(true);
    expect(during.closesAt).toBe("21:00");

    const after = businessHoursStatus(crunch, new Date("2026-11-19T05:30:00Z")); // Wed 21:30 LA
    expect(after.open).toBe(false);
    expect(after.nextOpen).toEqual({ date: "2026-11-19", time: "15:00" });
  });
});

async function setup() {
  const rt = testRuntime(new MockLLMClient([]));
  const registry = new ToolRegistry()
    .register(createCalculatorTool())
    .register(
      createDateTimeTool({
        companyProfile: rt.services.companyProfile,
        scheduling: rt.services.scheduling,
        tickets: rt.services.tickets,
        defaultTimezone: "America/Los_Angeles",
      }),
    );
  const ctx = await toolCtx(rt, USERS.crunchManager);
  return { rt, registry, ctx };
}

describe("calculate and date_time tools through the registry", () => {
  it("calculate returns the formatted result and maps errors to validation_error", async () => {
    const { registry, ctx } = await setup();
    const ok = await registry.execute("calculate", { expression: "15% of 4,200" }, ctx);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.output).toMatchObject({ expression: "15% of 4,200", result: "630", value: 630 });
      expect(JSON.parse(ok.modelContent)).toEqual({ expression: "15% of 4,200", result: "630" });
    }
    const bad = await registry.execute("calculate", { expression: "15% of our revenue" }, ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errorType).toBe("validation_error");
      expect(bad.message).toMatch(/Unknown value 'our'. Use numbers only/);
    }
    const extra = await registry.execute("calculate", { expression: "1+1", code: "x" }, ctx);
    expect(extra.ok).toBe(false);
  });

  it("date_time now / resolve / add / between / hours", async () => {
    const { registry, ctx } = await setup();
    const out = async (args: Record<string, unknown>) => {
      const res = await registry.execute("date_time", args, ctx);
      if (!res.ok) throw new Error(res.message);
      return res.output as Record<string, unknown>;
    };
    expect(await out({ op: "now" })).toEqual({
      date: "2026-11-18",
      weekday: "Wednesday",
      time: "10:00",
      timezone: "America/Los_Angeles",
      open: false,
      todayHours: "15:00-21:00",
    });
    expect(await out({ op: "resolve", text: "next friday" })).toMatchObject({ date: "2026-11-27", weekday: "Friday" });
    expect(await out({ op: "add", days: 10 })).toEqual({ from: "2026-11-18", result: "2026-11-28", weekday: "Saturday" });
    expect(await out({ op: "add", date: "2027-01-31", months: 1 })).toMatchObject({ result: "2027-02-28" });
    // Crunch is open every day, so business days = calendar days.
    expect(await out({ op: "between", to: "Dec 25" })).toEqual({
      from: "2026-11-18",
      to: "2026-12-25",
      days: 37,
      businessDays: 37,
      weeks: 5.29,
    });
    expect(await out({ op: "hours" })).toEqual({
      date: "2026-11-18",
      weekday: "Wednesday",
      hours: "15:00-21:00",
      openNow: false,
      nextOpen: { date: "2026-11-18", time: "15:00" },
    });
    expect(await out({ op: "hours", date: "saturday" })).toMatchObject({ date: "2026-11-21", hours: "09:00-17:00" });

    const unknown = await registry.execute("date_time", { op: "resolve", text: "sometime soon" }, ctx);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.errorType).toBe("validation_error");
      expect(unknown.message).toMatch(/Ask the user for the exact date/);
    }
    const noAmount = await registry.execute("date_time", { op: "add" }, ctx);
    expect(noAmount.ok).toBe(false);
  });

  it("finds the earliest visible deadline even behind 200 newer tasks per status", async () => {
    const { rt, registry, ctx } = await setup();
    const manager = await svcCtx(rt, USERS.crunchManager);
    const staff = await toolCtx(rt, USERS.crunchEmployee);
    const add = (title: string, status: "open" | "in_progress", dueTime?: string, assigneeEmployeeId?: string) =>
      rt.services.tickets.createTicket(manager, { title, status, assignee: "desk", assigneeEmployeeId, dueDate: "2026-11-24", dueTime });
    await add("Other employee", "open", "07:30", "someone-else");
    await add("First visible", "in_progress", "08:00");
    for (let i = 0; i < 200; i++) {
      await add(`Later ${i}`, "open", "09:30");
      await add(`Untimed ${i}`, "in_progress");
    }
    const args = { op: "until", event: "next_task_due" };
    const mine = await registry.execute("date_time", args, staff);
    expect(mine.ok && mine.output).toMatchObject({ time: "08:00", label: expect.stringContaining("First visible") });
    const team = await registry.execute("date_time", args, ctx);
    expect(team.ok && team.output).toMatchObject({ time: "07:30", label: expect.stringContaining("Other employee") });
  });

  it("date_time until: a date, the next task due, and no saved shift", async () => {
    const { rt, registry, ctx } = await setup();
    const until = await registry.execute("date_time", { op: "until", date: "Dec 25" }, ctx);
    expect(until.ok && until.output).toMatchObject({ found: true, target: "2026-12-25", days: 37, weekday: "Friday" });

    const none = await registry.execute("date_time", { op: "until", event: "next_task_due" }, ctx);
    expect(none.ok && none.output).toEqual({ found: false, note: "No upcoming shift or task due date is saved. Say so; do not guess." });

    const sctx = await svcCtx(rt, USERS.crunchManager);
    await rt.services.tickets.createTicket(sctx, { title: "Order whiteboard markers", assignee: "manager", dueDate: "2026-11-24" });
    await rt.services.tickets.createTicket(sctx, { title: "Old task", assignee: "manager", dueDate: "2026-11-10" });
    await rt.services.tickets.createTicket(sctx, { title: "Later task", assignee: "manager", dueDate: "2026-12-10" });
    const task = await registry.execute("date_time", { op: "until", event: "next_task_due" }, ctx);
    expect(task.ok && task.output).toMatchObject({ found: true, target: "2026-11-24", days: 6, weekday: "Tuesday" });
    expect(task.ok && (task.output as { label: string }).label).toMatch(/Order whiteboard markers/);

    // Another company's tickets are invisible.
    const otherCtx = await toolCtx(rt, USERS.cafeManager);
    const other = await registry.execute("date_time", { op: "until", event: "next_task_due" }, otherCtx);
    expect(other.ok && other.output).toMatchObject({ found: false });

    const shift = await registry.execute("date_time", { op: "until", event: "next_shift" }, ctx);
    // No saved shift: the next task due is reported instead, labelled so the model can say so.
    expect(shift.ok && shift.output).toMatchObject({ found: true, target: "2026-11-24", days: 6 });
    expect(shift.ok && (shift.output as { label: string }).label).toMatch(/no upcoming shift is saved/);
  });

  it("ignores a model-supplied companyId", async () => {
    const { registry, ctx } = await setup();
    const res = await registry.execute("date_time", { op: "now", companyId: COMPANIES.cafe }, ctx);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.ignoredArguments).toEqual(["companyId"]);
      expect((res.output as { timezone: string }).timezone).toBe("America/Los_Angeles");
    }
  });
});

import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadCompanySeeds } from "../src/local/seeds";
import {
  buildQuestions,
  extractWithRules,
  looksLikeThread,
  normalizeMessages,
  parseThread,
  runIntake,
  toScheduleRequest,
  validateCandidates,
  type ExtractedConstraint,
  type IntakeContext,
  type IntakeMessage,
  type IntakeMode,
  type RawCandidate,
} from "../src/scheduling/intake";

// Pure unit tests: no LLM, no solver, no network.
const FIXED_NOW = new Date("2026-11-18T18:00:00Z"); // Wednesday
const PERIOD = { weekStart: "2026-11-23", periodEnd: "2026-11-29" };
const SEEDS = loadCompanySeeds(resolve("server/data/companies"));

const MANAGERS: Record<string, string[]> = {
  "harbor-lane-cafe": ["cafe-1", "cafe-2"],
  "brightpath-tutoring": ["tut-1", "tut-2"],
  "maple-main-goods": ["ret-1", "ret-2"],
};
const ACTORS: Record<string, string> = {
  "harbor-lane-cafe": "Maya Chen",
  "brightpath-tutoring": "Dana Whitfield",
  "maple-main-goods": "Rosa Delgado",
};

function ctxFor(companyId: string, mode: IntakeMode = "group_thread"): IntakeContext {
  const seed = SEEDS.find((s) => s.profile.companyId === companyId)!;
  return {
    mode,
    roster: seed.employees,
    managerEmployeeIds: MANAGERS[companyId],
    actorName: ACTORS[companyId],
    timezone: seed.profile.timezone,
    now: FIXED_NOW,
    period: PERIOD,
  };
}

const CAFE = "harbor-lane-cafe";
const TUTORING = "brightpath-tutoring";
const RETAIL = "maple-main-goods";

async function thread(companyId: string, text: string) {
  return runIntake({ mode: "group_thread", text }, ctxFor(companyId));
}

async function manager(companyId: string, text: string) {
  return runIntake({ mode: "manager_request", text }, ctxFor(companyId, "manager_request"));
}

/** Compact view of a constraint for assertions. */
const brief = (c: ExtractedConstraint) => ({
  kind: c.kind,
  status: c.status,
  who: c.employeeName ?? c.employeeRef,
  ...(c.date ? { date: c.date } : {}),
  ...(c.start ? { start: c.start } : {}),
  ...(c.end ? { end: c.end } : {}),
});

describe("parseThread", () => {
  it("parses plain Name: text lines", () => {
    const msgs = parseThread("Maya: I can't do Saturday\nJordan: I'd prefer evenings next week");
    expect(msgs).toEqual([
      { index: 0, speaker: "Maya", text: "I can't do Saturday" },
      { index: 1, speaker: "Jordan", text: "I'd prefer evenings next week" },
    ]);
  });

  it("parses WhatsApp/iMessage bracket stamps with a local sentAt", () => {
    const msgs = parseThread("[11/20/26, 9:14 PM] Maya Chen: hi\n[2026-11-21 08:05] Theo Martins: yo");
    expect(msgs[0]).toMatchObject({ speaker: "Maya Chen", sentAt: "2026-11-20T21:14:00", text: "hi" });
    expect(msgs[1]).toMatchObject({ speaker: "Theo Martins", sentAt: "2026-11-21T08:05:00", text: "yo" });
  });

  it("parses Android-style 'date, time - Name: text' stamps", () => {
    const [m] = parseThread("20/11/2026, 21:14 - Lena Novak: off Friday");
    expect(m).toMatchObject({ speaker: "Lena Novak", sentAt: "2026-11-20T21:14:00", text: "off Friday" });
  });

  it("parses 'Name (time):', 'time Name:' and bulleted / quoted lines", () => {
    const msgs = parseThread("Sam (9:14 PM): one\n9:15 PM Lena: two\n- Theo: three\n> Priya Patel: four");
    expect(msgs.map((m) => [m.speaker, m.text])).toEqual([
      ["Sam", "one"],
      ["Lena", "two"],
      ["Theo", "three"],
      ["Priya Patel", "four"],
    ]);
  });

  it("appends continuation lines and keeps a leading speakerless message", () => {
    const msgs = parseThread("Schedule chat\nMaya: line one\nline two\n\nNote: 9:30 start Monday\nTheo: ok");
    expect(msgs).toEqual([
      { index: 0, speaker: null, text: "Schedule chat" },
      { index: 1, speaker: "Maya", text: "line one\nline two\nNote: 9:30 start Monday" },
      { index: 2, speaker: "Theo", text: "ok" },
    ]);
  });

  it("does not treat URLs or long sentences as speakers", () => {
    const msgs = parseThread("Maya: see\nhttps://example.com/schedule\nthis is a much longer sentence that goes on: and on");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].text).toContain("https://example.com/schedule");
  });

  it("normalizeMessages trims, drops empty and re-indexes", () => {
    expect(
      normalizeMessages([
        { speaker: " Maya ", text: "  hi " },
        { speaker: "Theo", text: "   " },
        { speaker: "", text: "x", sentAt: "2026-11-22T10:00:00Z" },
      ]),
    ).toEqual([
      { index: 0, speaker: "Maya", text: "hi" },
      { index: 1, speaker: null, text: "x", sentAt: "2026-11-22T10:00:00Z" },
    ]);
  });

  it("looksLikeThread needs two speakers or three speaker lines", () => {
    expect(looksLikeThread("Maya: hi\nTheo: hey")).toBe(true);
    expect(looksLikeThread("Maya: a\nMaya: b\nMaya: c")).toBe(true);
    expect(looksLikeThread("Maya: a\nMaya: b")).toBe(false);
    expect(looksLikeThread("Theo can't work Tuesday. Note: 9:30 start")).toBe(false);
  });
});

describe("rules + validation: people", () => {
  it("first person belongs to the speaker", async () => {
    const r = await thread(CAFE, "Lena Novak: I can't do Saturday");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Lena Novak", date: "2026-11-28" },
    ]);
  });

  it("resolves a first-name speaker handle", async () => {
    const r = await thread(CAFE, "Theo: I'm out Tuesday");
    expect(r.constraints[0]).toMatchObject({ employeeId: "cafe-6", status: "apply", date: "2026-11-24" });
  });

  it("a manager can set constraints for others", async () => {
    const r = await thread(CAFE, "Jordan Ruiz: Theo is off Wednesday btw");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Theo Martins", date: "2026-11-25" },
    ]);
  });

  it("a coworker naming someone else → needs_confirmation", async () => {
    const r = await thread(CAFE, "Priya Patel: Sam is out Friday");
    expect(r.constraints[0]).toMatchObject({ status: "needs_confirmation", employeeName: "Sam Okafor" });
    expect(r.constraints[0].reason).toContain("only Sam Okafor or a manager");
    expect(r.request.unavailability).toBeUndefined();
  });

  it("an unknown speaker cannot set their own constraint", async () => {
    const r = await thread(CAFE, "Random Guy: I'm off Thursday");
    expect(r.constraints[0]).toMatchObject({ status: "rejected" });
    expect(r.constraints[0].reason).toContain("not on this company's roster");
  });

  it("an unknown speaker naming an employee → needs_confirmation", async () => {
    const r = await thread(CAFE, "Customer: Theo can't work Friday");
    expect(r.constraints[0]).toMatchObject({ status: "needs_confirmation", employeeName: "Theo Martins" });
  });

  it("ambiguous Sam at brightpath asks which one", async () => {
    const r = await thread(TUTORING, "Dana Whitfield: Sam can't make Tuesday");
    expect(r.constraints[0]).toMatchObject({ status: "needs_confirmation", employeeRef: "Sam" });
    expect(r.questions).toEqual([
      {
        messageIndex: 0,
        text: 'Dana Whitfield said "Sam can\'t make Tuesday" — "Sam" could be Sam Lee or Sam Ortiz. Which one?',
      },
    ]);
  });

  it("a full name disambiguates Sam", async () => {
    const r = await thread(TUTORING, "Dana Whitfield: Sam Ortiz needs Thursday off");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Sam Ortiz", date: "2026-11-26" },
    ]);
  });

  it("someone from another company is rejected", async () => {
    const r = await manager(RETAIL, "Maya can't work Friday");
    expect(r.constraints[0]).toMatchObject({ status: "rejected", employeeRef: "Maya" });
    expect(r.constraints[0].reason).toContain("not on this company's roster");
  });

  it("a role is not a single person", async () => {
    const r = await thread(TUTORING, "Elijah Brooks: the tutors can't work Friday");
    expect(r.constraints[0]).toMatchObject({ status: "needs_confirmation", employeeRef: "tutors" });
    expect(r.constraints[0].reason).toContain("refers to a role");
  });

  it("manager_request: two people in one sentence", async () => {
    const r = await manager(CAFE, "Theo can't work Tuesday and Sam only mornings");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Theo Martins", date: "2026-11-24" },
      { kind: "available_only", status: "apply", who: "Sam Okafor", end: "12:00" },
    ]);
    expect(r.messages[0].speaker).toBe("Maya Chen");
  });

  it("manager_request: first person is the manager", async () => {
    const r = await manager(CAFE, "I'm out Monday");
    expect(r.constraints[0]).toMatchObject({ status: "apply", employeeName: "Maya Chen", date: "2026-11-23" });
  });

  it("'Theo and Sam' both get the constraint", async () => {
    const r = await manager(CAFE, "Theo and Sam are off this weekend");
    expect(r.constraints.map((c) => `${c.employeeName} ${c.date}`)).toEqual([
      "Theo Martins 2026-11-28",
      "Theo Martins 2026-11-29",
      "Sam Okafor 2026-11-28",
      "Sam Okafor 2026-11-29",
    ]);
  });
});

describe("rules + validation: days and times", () => {
  it("lists and ranges of days", async () => {
    const r = await manager(CAFE, "Lena is off Friday and Saturday. Priya can't do Mon-Wed");
    expect(r.constraints.map((c) => `${c.employeeName} ${c.date}`)).toEqual([
      "Lena Novak 2026-11-27",
      "Lena Novak 2026-11-28",
      "Priya Patel 2026-11-23",
      "Priya Patel 2026-11-24",
      "Priya Patel 2026-11-25",
    ]);
  });

  it.each([
    ["Sam's out on the 28th", "2026-11-28"],
    ["Sam is out Nov 28", "2026-11-28"],
    ["Sam is out 11/28", "2026-11-28"],
    ["Sam is out 2026-11-28", "2026-11-28"],
    ["Sam is out Saturday the 28th", "2026-11-28"],
  ])("date form: %s", async (text, date) => {
    const r = await manager(CAFE, text);
    expect(r.constraints.map(brief)).toEqual([{ kind: "unavailable", status: "apply", who: "Sam Okafor", date }]);
  });

  it("a weekday is resolved inside the period with a note", async () => {
    const r = await manager(CAFE, "Theo can't work Tuesday");
    expect(r.constraints[0]).toMatchObject({ weekday: "tuesday", date: "2026-11-24", reason: "Tuesday resolved to 2026-11-24" });
  });

  it("a date outside the period is rejected", async () => {
    const r = await thread(CAFE, "Sam Okafor: I'm out Dec 5");
    expect(r.constraints[0]).toMatchObject({ status: "rejected", date: "2026-12-05" });
    expect(r.constraints[0].reason).toBe("date 2026-12-05 is outside the requested period 2026-11-23 to 2026-11-29");
  });

  it("'tomorrow' uses the message's sentAt, else ctx.now", async () => {
    const late = await thread(CAFE, "[2026-11-22 21:00] Lena Novak: I can't do tomorrow");
    expect(late.constraints[0]).toMatchObject({ status: "apply", date: "2026-11-23" });
    const now = await thread(CAFE, "Lena Novak: I can't do tomorrow");
    expect(now.constraints[0]).toMatchObject({ status: "rejected", date: "2026-11-19" });
  });

  it.each([
    ["Priya is out until 2pm Friday", { date: "2026-11-27", end: "14:00" }],
    ["Theo can't work after 3 on Tuesday", { date: "2026-11-24", start: "15:00" }],
    ["Lena is leaving at 1 on Monday", { date: "2026-11-23", start: "13:00" }],
    ["Theo can't work before 10 on Wednesday", { date: "2026-11-25", end: "10:00" }],
    ["Theo is out Saturday morning", { date: "2026-11-28", end: "12:00" }],
    ["Theo is busy Friday from 9:30 am to noon", { date: "2026-11-27", start: "09:30", end: "12:00" }],
  ])("partial-day unavailability: %s", async (text, expected) => {
    const r = await manager(CAFE, text);
    expect(r.constraints.filter((c) => c.status === "apply").map(({ date, start, end }) => ({ date, start, end }))).toEqual([
      { start: undefined, end: undefined, ...expected },
    ]);
  });

  it("only after 4pm Monday → available_only", async () => {
    const r = await manager(CAFE, "Sam can only work after 4pm Monday");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "available_only", status: "apply", who: "Sam Okafor", date: "2026-11-23", start: "16:00" },
    ]);
  });

  it("morning-only on specific days, and 'available 9-2 only'", async () => {
    const r = await thread(CAFE, "Sam Okafor: Can only work mornings Tues and Thurs\nPriya Patel: available 9-2 only on Thursday");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "available_only", status: "apply", who: "Sam Okafor", date: "2026-11-24", end: "12:00" },
      { kind: "available_only", status: "apply", who: "Sam Okafor", date: "2026-11-26", end: "12:00" },
      { kind: "available_only", status: "apply", who: "Priya Patel", date: "2026-11-26", start: "09:00", end: "14:00" },
    ]);
  });

  it("a standing 'can't do mornings' becomes available from noon", async () => {
    const r = await manager(CAFE, "Theo can't do mornings");
    expect(r.constraints.map(brief)).toEqual([{ kind: "available_only", status: "apply", who: "Theo Martins", start: "12:00" }]);
  });

  it("start >= end is rejected", () => {
    const msgs: IntakeMessage[] = [{ index: 0, speaker: "Maya Chen", text: "Theo works 5 to 9 Friday" }];
    const [c] = validateCandidates(
      [{ kind: "available_only", employeeRef: "Theo", messageIndex: 0, evidence: "Theo works 5 to 9 Friday", weekday: "friday", start: "17:00", end: "09:00", origin: "model" }],
      msgs,
      ctxFor(CAFE),
    );
    expect(c).toMatchObject({ status: "rejected" });
    expect(c.reason).toContain("not before end");
  });
});

describe("rules + validation: kinds", () => {
  it("prefers and avoids become preferences", async () => {
    const r = await manager(CAFE, "Jordan prefers evenings. Priya would rather not close Saturday. Lena hates closing");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "prefers", status: "apply", who: "Jordan Ruiz", start: "17:00" },
      { kind: "avoids", status: "apply", who: "Priya Patel", date: "2026-11-28", start: "17:00" },
      { kind: "avoids", status: "apply", who: "Lena Novak", start: "17:00" },
    ]);
    expect(r.request.preferences).toEqual([
      { employee: "Jordan Ruiz", kind: "prefers", start: "17:00" },
      { employee: "Priya Patel", kind: "avoids", date: "2026-11-28", start: "17:00" },
      { employee: "Lena Novak", kind: "avoids", start: "17:00" },
    ]);
  });

  it("'more hours' is not a window and is ignored", async () => {
    const r = await thread(CAFE, "Lena Novak: I would love more hours");
    expect(r.constraints).toEqual([]);
    expect(r.ignoredMessageIndexes).toEqual([0]);
  });

  it("'7-11 shifts' and 'weekday mornings' preferences", async () => {
    const r = await manager(RETAIL, "Omar prefers 7-11 shifts");
    expect(r.constraints.map(brief)).toEqual([{ kind: "prefers", status: "apply", who: "Omar Farouk", start: "07:00", end: "11:00" }]);
    const w = await thread(RETAIL, "Omar Farouk: I'd like weekday mornings");
    expect(w.constraints.map((c) => c.date)).toEqual(["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"]);
  });

  it("hedged wording → needs_confirmation", async () => {
    const r = await manager(CAFE, "Theo might be out Wednesday");
    expect(r.constraints[0]).toMatchObject({ status: "needs_confirmation", reason: "the wording is tentative" });
    expect(r.request.unavailability).toBeUndefined();
  });

  it("hedged first-person absences are extracted as needs_confirmation", async () => {
    const r = await thread(
      CAFE,
      "Lena Novak: I might not be able to work Friday morning\nTheo Martins: I may not be able to do Sunday\nPriya Patel: probably can't make Monday",
    );
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "needs_confirmation", who: "Lena Novak", date: "2026-11-27", end: "12:00" },
      { kind: "unavailable", status: "needs_confirmation", who: "Theo Martins", date: "2026-11-29" },
      { kind: "unavailable", status: "needs_confirmation", who: "Priya Patel", date: "2026-11-23" },
    ]);
  });

  it("swap/cover offers are never applied", async () => {
    const r = await thread(CAFE, "Theo Martins: I can cover Lena's Saturday shift");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "swap_or_cover", status: "needs_confirmation", who: "Theo Martins", date: "2026-11-28" },
    ]);
    expect(toScheduleRequest(r.constraints, PERIOD, [r.constraints[0].id])).toEqual(PERIOD);
  });

  it("'can't cover' and a bare 'shift swap' topic are not offers", async () => {
    const r = await thread(CAFE, "Theo Martins: I can't cover Saturday\nPriya Patel: Shift swap thread");
    expect(r.constraints).toEqual([]);
  });

  it("a later message from the same speaker cancels an earlier absence", async () => {
    const r = await thread(CAFE, "Lena Novak: I can't do Saturday\nLena Novak: never mind, I'm free Saturday after all");
    expect(r.constraints).toEqual([]);
    expect(r.ignoredMessageIndexes).toEqual([1]);
    const caps = await thread(CAFE, "Lena Novak: I'm off the 28th\nLena Novak: I CAN work Saturday after all");
    expect(caps.constraints).toEqual([]);
  });

  it("cancellation needs the same speaker", async () => {
    const r = await thread(CAFE, "Maya Chen: Lena is off Saturday\nPriya Patel: Lena can work Saturday");
    expect(r.constraints.map(brief)).toEqual([{ kind: "unavailable", status: "apply", who: "Lena Novak", date: "2026-11-28" }]);
  });

  it("evidence is always a verbatim substring of its message", async () => {
    const r = await thread(CAFE, "Priya Patel: out until 2pm Friday, dentist\nalso leaving at 1 on Monday. Rather not close on Sunday!");
    expect(r.constraints.length).toBe(3);
    for (const c of r.constraints) expect(r.messages[c.messageIndex].text.includes(c.evidence)).toBe(true);
  });
});

describe("validateCandidates on model output", () => {
  const msgs: IntakeMessage[] = [{ index: 0, speaker: "Lena Novak", text: "My kid has a recital Thursday evening" }];
  const base: RawCandidate = {
    kind: "unavailable",
    employeeRef: "self",
    messageIndex: 0,
    evidence: "My kid has a recital Thursday evening",
    weekday: "thursday",
    origin: "model",
  };

  it("accepts a grounded model candidate", () => {
    const [c] = validateCandidates([{ ...base, start: "17:00" }], msgs, ctxFor(CAFE));
    expect(c).toMatchObject({ status: "apply", employeeName: "Lena Novak", date: "2026-11-26", start: "17:00", origin: "model" });
  });

  it("rejects an invented time", () => {
    const [c] = validateCandidates([{ ...base, start: "18:30" }], msgs, ctxFor(CAFE));
    expect(c).toMatchObject({ status: "rejected" });
    expect(c.reason).toContain("time 18:30 was not stated");
  });

  it("rejects evidence that is not in the message", () => {
    const [c] = validateCandidates([{ ...base, evidence: "Lena is out Thursday" }], msgs, ctxFor(CAFE));
    expect(c.status).toBe("rejected");
    expect(c.reason).toContain("evidence");
  });

  it("rejects a windowless, dayless preference and a dayless absence", () => {
    const out = validateCandidates(
      [
        { ...base, kind: "prefers", weekday: undefined },
        { ...base, kind: "unavailable", weekday: undefined },
      ],
      msgs,
      ctxFor(CAFE),
    );
    expect(out.map((c) => c.status)).toEqual(["rejected", "rejected"]);
  });

  it("de-duplicates identical constraints and assigns stable ids", () => {
    const out = validateCandidates([base, { ...base, origin: "rule" }, { ...base, weekday: "friday" }], msgs, ctxFor(CAFE));
    expect(out.map((c) => c.id)).toEqual(["0-0", "0-1"]);
    expect(out[0].origin).toBe("model");
  });

  it("hedged flag → needs_confirmation with a question", () => {
    const out = validateCandidates([{ ...base, hedged: true }], msgs, ctxFor(CAFE));
    expect(out[0].status).toBe("needs_confirmation");
    expect(buildQuestions(out)).toEqual([
      { messageIndex: 0, text: 'Lena Novak said "My kid has a recital Thursday evening" — the wording is tentative. Should this apply?' },
    ]);
  });
});

describe("toScheduleRequest", () => {
  it("includes confirmed needs_confirmation items with a resolved employee only", async () => {
    const r = await thread(TUTORING, "Ivy Tran: Nora is out Friday\nIvy Tran: Sam is off Saturday\nIvy Tran: I'm busy Monday");
    const [nora, sam, ivy] = r.constraints;
    expect([nora.status, sam.status, ivy.status]).toEqual(["needs_confirmation", "needs_confirmation", "apply"]);
    expect(r.request).toEqual({ ...PERIOD, unavailability: [{ employee: "Ivy Tran", date: "2026-11-23" }] });
    expect(toScheduleRequest(r.constraints, PERIOD, [nora.id, sam.id])).toEqual({
      ...PERIOD,
      unavailability: [
        { employee: "Nora Haddad", date: "2026-11-27" },
        { employee: "Ivy Tran", date: "2026-11-23" },
      ],
    });
  });

  it("never includes rejected items even when 'confirmed'", async () => {
    const r = await thread(CAFE, "Random Guy: I'm off Thursday");
    expect(toScheduleRequest(r.constraints, PERIOD, [r.constraints[0].id])).toEqual(PERIOD);
  });
});

describe("runIntake with a model extractor", () => {
  it("sends only uncovered messages and validates what comes back", async () => {
    const extractor = vi.fn(async (messages: IntakeMessage[]): Promise<RawCandidate[]> => [
      { kind: "unavailable", employeeRef: "self", messageIndex: messages[0].index, evidence: "recital Thursday evening", weekday: "thursday", start: "17:00", origin: "rule" },
      { kind: "unavailable", employeeRef: "self", messageIndex: messages[0].index, evidence: "recital", weekday: "friday", start: "19:00", origin: "model" },
      // Not an uncovered message: dropped before validation.
      { kind: "unavailable", employeeRef: "Theo", messageIndex: 0, evidence: "x", weekday: "monday", origin: "model" },
    ]);
    const r = await runIntake(
      { mode: "group_thread", messages: [
        { speaker: "Theo Martins", text: "I can't do Saturday" },
        { speaker: "Lena Novak", text: "thanks!" },
        { speaker: "Lena Novak", text: "My kid has a recital Thursday evening" },
      ] },
      ctxFor(CAFE),
      extractor,
    );
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(extractor.mock.calls[0][0].map((m) => m.index)).toEqual([2]);
    expect(r.model).toEqual({ used: true, messagesSent: 1 });
    expect(r.constraints.map((c) => [c.id, c.origin, c.status, c.employeeName, c.date])).toEqual([
      ["0-0", "rule", "apply", "Theo Martins", "2026-11-28"],
      ["2-0", "model", "apply", "Lena Novak", "2026-11-26"],
      ["2-1", "model", "rejected", "Lena Novak", "2026-11-27"],
    ]);
    expect(r.ignoredMessageIndexes).toEqual([1]);
  });

  it("tolerates a failing model and is not called when everything is covered", async () => {
    const failing = vi.fn(async () => {
      throw new Error("ollama down");
    });
    const r = await runIntake({ mode: "group_thread", text: "Lena Novak: see you at the Saturday meeting" }, ctxFor(CAFE), failing);
    expect(r.model).toEqual({ used: true, messagesSent: 1, error: "ollama down" });
    expect(r.constraints).toEqual([]);

    const unused = vi.fn(async () => []);
    const covered = await runIntake({ mode: "group_thread", text: "Lena Novak: I can't do Saturday\nTheo Martins: lol ok" }, ctxFor(CAFE), unused);
    expect(unused).not.toHaveBeenCalled();
    expect(covered.model).toEqual({ used: false, messagesSent: 0 });
    expect(covered.ignoredMessageIndexes).toEqual([1]);
  });

  it("manager_request requires text", async () => {
    await expect(runIntake({ mode: "manager_request" }, ctxFor(CAFE, "manager_request"))).rejects.toThrow("needs text");
  });
});

describe("end-to-end café thread", () => {
  const THREAD = `[11/20/26, 9:14 PM] Maya Chen: Hey all, posting next week's schedule Sunday. Send me your availability!
[11/20/26, 9:16 PM] Lena Novak: I can't do Saturday, my sister's wedding
[11/20/26, 9:17 PM] Theo Martins: I'd prefer evenings next week if possible
[11/20/26, 9:20 PM] Sam Okafor: Can only work mornings Tues and Thurs
[11/20/26, 9:21 PM] Priya Patel: out until 2pm Friday, dentist
also leaving at 1 on Monday
[11/20/26, 9:25 PM] Jordan Ruiz: Theo is off Wednesday btw, he told me
[11/20/26, 9:26 PM] Priya Patel: Sam's out on the 26th I think
[11/20/26, 9:30 PM] Theo Martins: I can cover Lena's Saturday shift
[11/20/26, 9:31 PM] Lena Novak: never mind, I'm free Saturday after all
[11/20/26, 9:33 PM] Sam Okafor: lol ok
[11/20/26, 9:34 PM] Priya Patel: rather not close on Sunday
[11/20/26, 9:35 PM] Maya Chen: thanks!
[11/20/26, 9:40 PM] Sam Okafor: I'm out Dec 5
[11/20/26, 9:41 PM] Jordan Ruiz: Lena hates closing`;

  it("produces the exact ScheduleRequest and questions", async () => {
    const r = await thread(CAFE, THREAD);
    expect(r.messages).toHaveLength(14);
    expect(r.messages[4].text).toBe("out until 2pm Friday, dentist\nalso leaving at 1 on Monday");
    expect(r.request).toEqual({
      weekStart: "2026-11-23",
      periodEnd: "2026-11-29",
      unavailability: [
        { employee: "Priya Patel", date: "2026-11-27", end: "14:00" },
        { employee: "Priya Patel", date: "2026-11-23", start: "13:00" },
        { employee: "Theo Martins", date: "2026-11-25" },
      ],
      availabilityLimits: [
        { employee: "Sam Okafor", date: "2026-11-24", end: "12:00" },
        { employee: "Sam Okafor", date: "2026-11-26", end: "12:00" },
      ],
      preferences: [
        { employee: "Priya Patel", kind: "avoids", date: "2026-11-29", start: "17:00" },
        { employee: "Lena Novak", kind: "avoids", start: "17:00" },
      ],
    });
    expect(r.constraints.filter((c) => c.status === "needs_confirmation").map((c) => [c.id, c.kind, c.employeeName])).toEqual([
      ["2-0", "prefers", "Theo Martins"],
      ["6-0", "unavailable", "Sam Okafor"],
      ["7-0", "swap_or_cover", "Theo Martins"],
    ]);
    expect(r.questions).toHaveLength(3);
    expect(r.constraints.filter((c) => c.status === "rejected").map((c) => c.id)).toEqual(["12-0"]);
    expect(r.ignoredMessageIndexes).toEqual([8, 9, 11]);
  });
});

describe("review regressions", () => {
  it("#1 weekday constraints in a multi-week period expand to one dated entry per match", async () => {
    const ctx = { ...ctxFor(CAFE), period: { weekStart: "2026-11-23", periodEnd: "2026-12-06" } };
    const r = await runIntake({ mode: "group_thread", text: "Priya Patel: I can't work Saturdays\nSam Okafor: I'd prefer Sunday evenings" }, ctx);
    expect(r.constraints[0]).toMatchObject({ status: "apply", weekday: "saturday", reason: "applies every Saturday in the period" });
    expect(r.request).toEqual({
      weekStart: "2026-11-23",
      periodEnd: "2026-12-06",
      unavailability: [
        { employee: "Priya Patel", date: "2026-11-28" },
        { employee: "Priya Patel", date: "2026-12-05" },
      ],
      preferences: [
        { employee: "Sam Okafor", kind: "prefers", date: "2026-11-29", start: "17:00" },
        { employee: "Sam Okafor", kind: "prefers", date: "2026-12-06", start: "17:00" },
      ],
    });
  });

  it("#2 manager_request: a forwarded 'Name:' line keeps its speaker and authority rules", async () => {
    const r = await manager(CAFE, "Priya: Sam can't work Saturday");
    expect(r.messages).toEqual([{ index: 0, speaker: "Priya", text: "Sam can't work Saturday" }]);
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "needs_confirmation", who: "Sam Okafor", date: "2026-11-28" },
    ]);
    expect(r.request.unavailability).toBeUndefined();

    // Unlabelled (or "Heads up:") text is the manager's own; a later continuation line belongs to the forwarded speaker.
    const mixed = await manager(CAFE, "Heads up: Lena is out Friday\nTheo: I'm off Monday\nalso Sam is out Tuesday");
    expect(mixed.messages.map((m) => m.speaker)).toEqual(["Maya Chen", "Theo"]);
    expect(mixed.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Lena Novak", date: "2026-11-27" },
      { kind: "unavailable", status: "apply", who: "Theo Martins", date: "2026-11-23" },
      { kind: "unavailable", status: "needs_confirmation", who: "Sam Okafor", date: "2026-11-24" },
    ]);
  });

  it("#3 duplicates keep the most trusted status", async () => {
    const own = await thread(CAFE, "Priya: Sam can't work Saturday\nSam: yeah I can't work Saturday");
    expect(own.constraints.map((c) => [c.id, c.status, c.employeeName])).toEqual([["1-0", "apply", "Sam Okafor"]]);
    expect(own.constraints[0].evidence).toBe("yeah I can't work Saturday");
    const confirmed = await thread(CAFE, "Theo: maybe I can't do Sunday\nTheo: confirmed, I can't work Sunday");
    expect(confirmed.constraints.map((c) => [c.id, c.status])).toEqual([["1-0", "apply"]]);
  });

  it("#4 a hedge in another clause of the sentence still counts", async () => {
    const r = await thread(CAFE, "Maya: Sam can't work Saturday, I think\nJordan: Theo is out Friday, not 100% sure");
    expect(r.constraints.map((c) => c.status)).toEqual(["needs_confirmation", "needs_confirmation"]);
  });

  it("#5 model evidence that omits the hedge is still hedged", () => {
    const msgs: IntakeMessage[] = [{ index: 0, speaker: "Theo", text: "Sunday's a no-go for me, not sure yet" }];
    const [c] = validateCandidates(
      [{ kind: "unavailable", employeeRef: "self", messageIndex: 0, evidence: "Sunday's a no-go for me", weekday: "sunday", origin: "model" }],
      msgs,
      ctxFor(CAFE),
    );
    expect(c.status).toBe("needs_confirmation");
  });

  it("#6 chit-chat and past tense are not absences; weak signals need confirmation", async () => {
    const r = await thread(
      CAFE,
      [
        "Lena: we're out of milk on Saturday",
        "Lena: Saturday was so busy lol",
        "Lena: the cafe took off on Saturday",
        "Lena: I was off Saturday so I missed it",
        "Lena: I'm sick of closing on Sundays",
        "Lena: busy Monday",
        "Lena: I'm busy Tuesday",
        "Lena: called in sick Wednesday",
      ].join("\n"),
    );
    expect(r.constraints.map((c) => [c.messageIndex, c.kind, c.status, c.date])).toEqual([
      [4, "avoids", "needs_confirmation", "2026-11-29"],
      [5, "unavailable", "needs_confirmation", "2026-11-23"],
      [6, "unavailable", "apply", "2026-11-24"],
      [7, "unavailable", "apply", "2026-11-25"],
    ]);
  });

  it("#7 a question without '?' is never applied", async () => {
    const r = await thread(CAFE, "Maya: Sam are you off Saturday\nJordan: is he out Friday");
    // Named person: surfaced for confirmation. "is he …": unclear who, so nothing from rules.
    expect(r.constraints.map((c) => [c.employeeName, c.status, c.reason])).toEqual([
      ["Sam Okafor", "needs_confirmation", "asked as a question"],
    ]);
    expect(r.request.unavailability).toBeUndefined();
  });

  it("#8 'noon-close' / 'open-2' keep only the stated boundary", async () => {
    const r = await thread(CAFE, "Sam: only noon-close Friday\nPriya: only open-2 Thursday");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "available_only", status: "apply", who: "Sam Okafor", date: "2026-11-27", start: "12:00" },
      { kind: "available_only", status: "apply", who: "Priya Patel", date: "2026-11-26", end: "14:00" },
    ]);
  });

  it("#9 'Lena and I' includes the speaker", async () => {
    const r = await thread(CAFE, "Theo: Lena and I can't work Sunday");
    expect(r.constraints.map((c) => [c.employeeName, c.status])).toEqual([
      ["Lena Novak", "needs_confirmation"],
      ["Theo Martins", "apply"],
    ]);
  });

  it("#10 a correction moves the speaker's previous absence", async () => {
    const r = await thread(CAFE, "Theo: I can't work Saturday\nTheo: actually I can't work Sunday instead");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Theo Martins", date: "2026-11-29" },
    ]);
    expect(r.ignoredMessageIndexes).toEqual([]);
  });
});

describe("live-evaluation regressions", () => {
  const fakeModel = () => vi.fn(async (_m: IntakeMessage[]): Promise<RawCandidate[]> => []);

  it("A: a greeted/addressed name is not the subject", async () => {
    const r = await thread(TUTORING, "Ivy Tran: hey dana I'm gonna be out of town the 27th-29th\nNora Haddad: @Dana I can't do Nov 27-28");
    expect(r.constraints.map((c) => `${c.employeeName} ${c.date} ${c.status}`)).toEqual([
      "Ivy Tran 2026-11-27 apply",
      "Ivy Tran 2026-11-28 apply",
      "Ivy Tran 2026-11-29 apply",
      "Nora Haddad 2026-11-27 apply",
      "Nora Haddad 2026-11-28 apply",
    ]);
    const retail = await thread(RETAIL, "Alex Kim: fyi rosa i'm not available sat after 3\nRosa Delgado: fyi Alex is off Friday");
    expect(retail.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Alex Kim", date: "2026-11-28", start: "15:00" },
      { kind: "unavailable", status: "apply", who: "Alex Kim", date: "2026-11-27" },
    ]);
  });

  it("A: date ranges expand ('27th through 29th', '11/27-11/28')", async () => {
    const r = await manager(CAFE, "Theo is out the 27th through 29th. Lena is off 11/27-11/28");
    expect(r.constraints.map((c) => `${c.employeeName} ${c.date}`)).toEqual([
      "Theo Martins 2026-11-27",
      "Theo Martins 2026-11-28",
      "Theo Martins 2026-11-29",
      "Lena Novak 2026-11-27",
      "Lena Novak 2026-11-28",
    ]);
  });

  it("B: planning chatter and policy are not absences; a request asked as a question needs confirmation", async () => {
    const model = fakeModel();
    const r = await runIntake(
      {
        mode: "group_thread",
        text: "Maya Chen: Schedule for 11/23 week going out sunday. any conflicts?\nJordan Ruiz: nobody off fri unless approved\nLena Novak: can I get Saturday off?",
      },
      ctxFor(CAFE),
      model,
    );
    expect(r.constraints.map((c) => [c.messageIndex, c.employeeName, c.status, c.reason])).toEqual([
      [2, "Lena Novak", "needs_confirmation", "asked as a question"],
    ]);
    expect(model.mock.calls[0][0].map((m) => m.index)).toEqual([0]);
  });

  it.each([
    ["Lena Novak: have to be out by 5 on Monday", { date: "2026-11-23", start: "17:00" }],
    ["Theo Martins: Fri I have to leave by 7pm", { date: "2026-11-27", start: "19:00" }],
    ["Priya Patel: leaving at 2 Tuesday", { date: "2026-11-24", start: "14:00" }],
    ["Sam Okafor: can't get there until 5 Wednesday", { date: "2026-11-25", end: "17:00" }],
    ["Jordan Ruiz: can't come in before 10 Thursday", { date: "2026-11-26", end: "10:00" }],
    ["Maya Chen: won't be in till 11 Saturday", { date: "2026-11-28", end: "11:00" }],
  ])("C: time direction — %s", async (text, expected) => {
    const r = await thread(CAFE, text);
    expect(r.constraints.map(({ status, date, start, end }) => ({ status, date, start, end }))).toEqual([
      { status: "apply", start: undefined, end: undefined, ...expected },
    ]);
  });

  it("D: 'any shift except' / 'but not' become absences and are also shown to the model", async () => {
    const model = fakeModel();
    const r = await runIntake(
      { mode: "group_thread", text: "Theo Martins: I can do any shift except sunday\nLena Novak: free all week but not Monday" },
      ctxFor(CAFE),
      model,
    );
    expect(r.constraints.map(brief)).toEqual([
      { kind: "unavailable", status: "apply", who: "Theo Martins", date: "2026-11-29" },
      { kind: "unavailable", status: "apply", who: "Lena Novak", date: "2026-11-23" },
    ]);
    expect(model.mock.calls[0][0].map((m) => m.index)).toEqual([0, 1]);
  });

  it("D: a rule candidate rejected for a parse reason sends its message to the model", async () => {
    const model = fakeModel();
    const r = await runIntake({ mode: "group_thread", text: "Theo Martins: only 5-2 Friday" }, ctxFor(CAFE), model);
    expect(r.constraints[0]).toMatchObject({ status: "rejected", reason: "start 17:00 is not before end 14:00" });
    expect(model).toHaveBeenCalledTimes(1);
    expect(r.ignoredMessageIndexes).toEqual([]);
  });

  it("D: holidays resolve to dates", async () => {
    const r = await thread(CAFE, "Priya Patel: I'm off Thanksgiving and Black Friday");
    expect(r.constraints.map((c) => c.date)).toEqual(["2026-11-26", "2026-11-27"]);
    const xmas = await runIntake(
      { mode: "group_thread", text: "Priya Patel: out Christmas Eve, Christmas and New Year's Day" },
      { ...ctxFor(CAFE), period: { weekStart: "2026-12-21", periodEnd: "2027-01-03" } },
    );
    expect(xmas.constraints.map((c) => c.date)).toEqual(["2026-12-24", "2026-12-25", "2027-01-01"]);
  });

  it("D: 'same as Priya' / 'me too' copy as needs_confirmation, never silently", async () => {
    const r = await thread(
      CAFE,
      "Priya Patel: can't work after 3 on Friday\nSam Okafor: same as Priya\nJordan Ruiz: me too\nLena Novak: same",
    );
    expect(r.constraints.map((c) => [c.employeeName, c.status, c.date, c.start])).toEqual([
      ["Priya Patel", "apply", "2026-11-27", "15:00"],
      ["Sam Okafor", "needs_confirmation", "2026-11-27", "15:00"],
      ["Jordan Ruiz", "needs_confirmation", "2026-11-27", "15:00"],
      ["Lena Novak", "needs_confirmation", "2026-11-27", "15:00"],
    ]);
    expect(r.questions[0].text).toBe('Sam Okafor said "same as Priya" — "same as Priya" copies another message; confirm it applies. Should this apply?');
    expect(r.request.unavailability).toEqual([{ employee: "Priya Patel", date: "2026-11-27", start: "15:00" }]);
  });
});

describe("re-review regressions", () => {
  it.each([
    ["Sam Okafor: can I have Saturday off? I have a wedding", "can I have Saturday off?"],
    ["Sam Okafor: I'm off Saturday, does that work?", "I'm off Saturday, does that work?"],
    ["Sam Okafor: Is it ok if I'm off Saturday, I have a wedding", "Is it ok if I'm off Saturday"],
  ])("1: a request asked as a question surfaces as needs_confirmation — %s", async (text, evidence) => {
    const r = await thread(CAFE, text);
    expect(r.constraints.map((c) => [c.kind, c.employeeName, c.date, c.status, c.reason, c.evidence])).toEqual([
      ["unavailable", "Sam Okafor", "2026-11-28", "needs_confirmation", "asked as a question", evidence],
    ]);
    expect(r.questions).toHaveLength(1);
    expect(r.request.unavailability).toBeUndefined();
  });

  it("1: model candidates from a question are also held for confirmation", () => {
    const msgs: IntakeMessage[] = [{ index: 0, speaker: "Sam Okafor", text: "any chance I could skip Saturday?" }];
    const [c] = validateCandidates(
      [{ kind: "unavailable", employeeRef: "self", messageIndex: 0, evidence: "skip Saturday", weekday: "saturday", origin: "model" }],
      msgs,
      ctxFor(CAFE),
    );
    expect(c).toMatchObject({ status: "needs_confirmation", reason: "asked as a question" });
  });

  it.each([
    ["Maya Chen: Theo is off Tuesday, can someone cover?", "Theo is off Tuesday", "can someone cover?"],
    ["Theo Martins: I'm off Tuesday, can anyone cover?", "I'm off Tuesday", "can anyone cover?"],
  ])("2: a cover request does not absorb the absence — %s", async (text, absence, cover) => {
    const r = await thread(CAFE, text);
    expect(r.constraints.map((c) => [c.kind, c.employeeName, c.date, c.status, c.evidence])).toEqual([
      ["unavailable", "Theo Martins", "2026-11-24", "apply", absence],
      ["swap_or_cover", "Theo Martins", "2026-11-24", "needs_confirmation", cover],
    ]);
    expect(r.request.unavailability).toEqual([{ employee: "Theo Martins", date: "2026-11-24" }]);
  });

  it("3: a hedge in a consequence clause does not hedge the absence; tail hedges still do", async () => {
    const r = await thread(CAFE, "Maya Chen: Sam can't work Saturday, so we'll probably need a sub\nMaya Chen: Sam can't work Sunday, I think");
    expect(r.constraints.map((c) => [c.date, c.status])).toEqual([
      ["2026-11-28", "apply"],
      ["2026-11-29", "needs_confirmation"],
    ]);
    const before = await thread(CAFE, "Maya Chen: Sam probably can't work Friday, so we'll need a sub");
    expect(before.constraints[0].status).toBe("needs_confirmation");
  });
});

describe("live v2 regressions", () => {
  it("3: hedge scope stays with its clause (manager_request)", async () => {
    const r = await manager(RETAIL, "Ben wants Sunday off if possible, and Mia can't work Monday or Tuesday");
    expect(r.constraints.map((c) => [c.employeeName, c.date, c.status])).toEqual([
      ["Ben Carter", "2026-11-29", "needs_confirmation"],
      ["Mia Johnson", "2026-11-23", "apply"],
      ["Mia Johnson", "2026-11-24", "apply"],
    ]);
  });

  it("4: a model date/weekday/relative day must be named in the message", () => {
    const msgs: IntakeMessage[] = [{ index: 0, speaker: "Alex Kim", text: "I have a family thing Monday, can't come in" }];
    const ctx = ctxFor(RETAIL);
    const base: RawCandidate = { kind: "unavailable", employeeRef: "self", messageIndex: 0, evidence: "I have a family thing Monday", origin: "model" };
    const out = [
      { ...base, date: "2026-11-24" },
      { ...base, weekday: "tuesday" as const },
      { ...base, relativeDay: "tomorrow" as const },
      { ...base, date: "2026-11-23" },
    ].map((c) => validateCandidates([c], msgs, ctx)[0]);
    expect(out.map((c) => [c.status, c.reason])).toEqual([
      ["rejected", "date not stated in the message"],
      ["rejected", "date not stated in the message"],
      ["rejected", expect.stringContaining("date not stated in the message")],
      ["apply", undefined],
    ]);
  });

  it("5: rules read 'X-Y works, can't stay later' as available_only", async () => {
    const r = await thread(CAFE, "Sam Okafor: Sat 7-12 works, can't stay later");
    expect(r.constraints.map(brief)).toEqual([
      { kind: "available_only", status: "apply", who: "Sam Okafor", date: "2026-11-28", start: "07:00", end: "12:00" },
    ]);
  });

  it("5: a model window that inverts the message is rejected", () => {
    const ctx = ctxFor(CAFE);
    const works: IntakeMessage[] = [{ index: 0, speaker: "Sam Okafor", text: "Sat 7-12 works, can't stay later" }];
    const [inverted] = validateCandidates(
      [{ kind: "unavailable", employeeRef: "self", messageIndex: 0, evidence: "Sat 7-12 works", weekday: "saturday", start: "07:00", end: "12:00", origin: "model" }],
      works,
      ctx,
    );
    expect(inverted).toMatchObject({ status: "rejected", reason: "contradicts the message" });

    const until: IntakeMessage[] = [{ index: 0, speaker: "Sam Okafor", text: "can't get there until 5 Wednesday" }];
    const [flipped, right] = validateCandidates(
      [
        { kind: "unavailable", employeeRef: "self", messageIndex: 0, evidence: "can't get there until 5 Wednesday", weekday: "wednesday", start: "17:00", origin: "model" },
        { kind: "unavailable", employeeRef: "self", messageIndex: 0, evidence: "can't get there until 5 Wednesday", weekday: "wednesday", end: "17:00", origin: "model" },
      ],
      until,
      ctx,
    );
    expect(flipped).toMatchObject({ status: "rejected", reason: "contradicts the message" });
    expect(right).toMatchObject({ status: "apply", end: "17:00" });
  });
});

describe("live v3 regression: model preferences need preference language", () => {
  it("rejects a model 'prefers' for a neutral or policy statement, keeps a real one", async () => {
    const { validateCandidates } = await import("../src/scheduling/intake/validate");
    const { loadCompanySeeds } = await import("../src/local/seeds");
    const seeds = loadCompanySeeds("server/data/companies");
    const cafe = seeds.find((s) => s.profile.companyId === "harbor-lane-cafe")!;
    const ctx = {
      mode: "group_thread" as const, roster: cafe.employees, managerEmployeeIds: ["cafe-1", "cafe-2"], actorName: "Maya Chen",
      timezone: cafe.profile.timezone, now: new Date("2026-11-18T18:00:00Z"), period: { weekStart: "2026-11-23", periodEnd: "2026-11-29" },
    };
    const messages = [
      { index: 0, speaker: "Sam Okafor", text: "Sunday is fine for me" },
      { index: 1, speaker: "Priya Patel", text: "I'd rather do mornings on Sunday" },
    ];
    const out = validateCandidates([
      { kind: "prefers", employeeRef: "self", messageIndex: 0, evidence: "Sunday is fine for me", weekday: "sunday", origin: "model" },
      { kind: "prefers", employeeRef: "self", messageIndex: 1, evidence: "I'd rather do mornings on Sunday", weekday: "sunday", end: "12:00", origin: "model" },
    ], messages, ctx);
    expect(out.find((c) => c.messageIndex === 0)?.status).toBe("rejected");
    expect(out.find((c) => c.messageIndex === 1)?.status).toBe("apply");
  });
});

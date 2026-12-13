import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { SolverProblem } from "../src/adapters/scheduling";
import { createApp } from "../src/app";
import type { ScheduleResult, ServiceContext, ServiceHttpExchange } from "../src/contracts";
import { LLMError, type LLMClient, type LLMRequest, type LLMResponse } from "../src/harness/types";
import { callTools, say } from "../src/llm/mockLlmClient";
import { runIntake } from "../src/scheduling/intake";
import { createModelExtractor, parseModelCandidates } from "../src/scheduling/intake/modelExtractor";
import type { IntakeContext, IntakeMessage, IntakeResult } from "../src/scheduling/intake/types";
import type { ScheduleFromMessagesOutput } from "../src/tools/scheduleFromMessagesTool";
import { COMPANIES, FIXED_NOW, NEXT_MONDAY, SEEDS, seedOf, svcCtx, testRuntime, toolCtx, USERS } from "./helpers";

const period = { weekStart: NEXT_MONDAY, periodEnd: "2026-11-29" };
const SATURDAY = "2026-11-28";

/** Pasted café group chat: one clear absence, one hedge, one cover offer. */
const CAFE_THREAD = [
  "Priya: I can't work Saturday",
  "Theo: maybe I can't do Sunday, not sure yet",
  "Sam: I can cover Theo's Sunday if needed",
].join("\n");

const LONG_CAFE_THREAD = [
  "Make the schedule for the week of November 23 from these staff messages.",
  "Priya: I can't work Saturday",
  ...Array.from({ length: 220 }, (_, i) => `Jordan: Thanks for sharing the photos from the fundraiser. The team really enjoyed seeing the decorations and everyone's costumes. Photo ${i} came out great!`),
  "Priya: I can work Saturday after all",
  "Theo: I can't work Tuesday",
].join("\n");

/**
 * Routes agent-loop calls (with tools) to a script and tool-free calls (the intake model extractor)
 * to a fixed extractor reply, so tests do not depend on whether the rules leave work for the model.
 */
class RoutedLLM implements LLMClient {
  readonly name = "routed-mock";
  readonly agentRequests: LLMRequest[] = [];
  readonly extractorRequests: LLMRequest[] = [];
  private cursor = 0;
  constructor(
    private readonly script: ((req: LLMRequest) => LLMResponse)[],
    private readonly extractor: (req: LLMRequest) => LLMResponse | Promise<LLMResponse> = () => say("[]"),
  ) {}
  async chat(req: LLMRequest): Promise<LLMResponse> {
    if (!req.tools?.length) {
      this.extractorRequests.push(structuredClone(req));
      return this.extractor(req);
    }
    this.agentRequests.push(structuredClone(req));
    const step = this.script[this.cursor++];
    if (!step) throw new Error("agent script exhausted");
    return step(req);
  }
}

function tracing(ctx: ServiceContext) {
  const exchanges: ServiceHttpExchange[] = [];
  return { ctx: { ...ctx, traceHttp: (e: ServiceHttpExchange) => exchanges.push(e) }, exchanges };
}

const assignedOn = (r: ScheduleResult, date: string, name: string) =>
  r.assignments.filter((a) => a.date === date && a.employeeNames.includes(name));

describe("solver preferences", () => {
  it("maps preferences to recurring preferred/undesired windows and notes them", async () => {
    const rt = testRuntime(new RoutedLLM([]));
    try {
      const { ctx, exchanges } = tracing(await svcCtx(rt, USERS.cafeManager));
      const result = await rt.services.scheduling.generateSchedule(ctx, {
        ...period,
        saveDraft: false,
        preferences: [
          { employee: "Priya", kind: "avoids", date: SATURDAY },
          { employee: "Lena Novak", kind: "prefers", weekday: "sunday", start: "07:00", end: "12:00" },
          { employee: "Theo", kind: "prefers", start: "12:00" },
        ],
      });
      const sent = exchanges.find((e) => e.path === "/v1/schedules/generate")!.request as SolverProblem;
      const byName = (name: string) => sent.employees.find((e) => e.name === name)!;
      expect(byName("Priya Patel").undesiredShifts).toEqual([{ day: "saturday", start: "00:00", end: "24:00" }]);
      expect(byName("Lena Novak").preferredShifts).toEqual([{ day: "sunday", start: "07:00", end: "12:00" }]);
      // No date/weekday → every weekday of the period.
      expect(byName("Theo Martins").preferredShifts).toHaveLength(7);
      expect(byName("Theo Martins").preferredShifts?.[0]).toMatchObject({ start: "12:00", end: "24:00" });
      // Existing roster preferences are kept for others.
      expect(byName("Sam Okafor").preferredShifts).toEqual(
        seedOf(COMPANIES.cafe).employees.find((e) => e.name === "Sam Okafor")!.preferredShifts,
      );
      expect(sent.companyId).toBe(COMPANIES.cafe);
      expect(result.notes).toEqual(expect.arrayContaining([
        expect.stringMatching(/Priya Patel would rather not work 00:00–24:00 on 2026-11-28 \(soft preference\)/),
        expect.stringMatching(/Lena Novak prefers 07:00–12:00 on sunday/),
      ]));
      expect(["feasible", "infeasible"]).toContain(result.status);
    } finally {
      rt.db.close();
    }
  });

  it("changes the solver's choice when a preference is the only difference", async () => {
    const rt = testRuntime(new RoutedLLM([]));
    try {
      const ctx = await svcCtx(rt, USERS.cafeManager);
      // Two interchangeable people for one position: the preference decides who gets it.
      const employees = [
        { id: "p-a", name: "Ana", maxHours: 40, availability: [{ day: "monday" as const, start: "06:00", end: "18:00" }] },
        { id: "p-b", name: "Bo", maxHours: 40, availability: [{ day: "monday" as const, start: "06:00", end: "18:00" }] },
      ];
      const shifts = [{ id: "mon", date: NEXT_MONDAY, start: "09:00", end: "12:00", requiredEmployees: 1 }];
      const pick = async (avoid: string) => (await rt.services.scheduling.generateSchedule(ctx, {
        weekStart: NEXT_MONDAY, periodEnd: NEXT_MONDAY, employees, shifts, saveDraft: false,
        preferences: [{ employee: avoid, kind: "avoids", weekday: "monday" }],
      })).assignments[0].employeeNames;
      expect(await pick("Ana")).toEqual(["Bo"]);
      expect(await pick("Bo")).toEqual(["Ana"]);
    } finally {
      rt.db.close();
    }
  });

  it("rejects unknown names and preferences outside the period, scoped to the company", async () => {
    const rt = testRuntime(new RoutedLLM([]));
    try {
      const ctx = await svcCtx(rt, USERS.cafeManager);
      await expect(rt.services.scheduling.generateSchedule(ctx, {
        ...period, preferences: [{ employee: "Alex Kim", kind: "prefers", weekday: "monday" }],
      })).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("No employee named") });
      await expect(rt.services.scheduling.generateSchedule(ctx, {
        ...period, preferences: [{ employee: "Priya", kind: "avoids", date: "2026-12-05" }],
      })).rejects.toMatchObject({ code: "invalid_input" });
      // The agent schema never exposes preferences.
      const tool = rt.registry.toLLMTools().find((t) => t.name === "generate_schedule")!;
      expect(JSON.stringify(tool.parameters)).not.toContain("preferences");
    } finally {
      rt.db.close();
    }
  });
});

describe("schedule_from_messages tool", () => {
  it("builds a draft from a pasted café thread, applying only verified constraints", async () => {
    const llm = new RoutedLLM([
      (req) => {
        expect(req.tools?.map((t) => t.name)).toContain("schedule_from_messages");
        const spec = req.tools!.find((t) => t.name === "schedule_from_messages")!;
        expect(Object.keys((spec.parameters as { properties: object }).properties).sort()).toEqual(["periodEnd", "weekStart"]);
        return callTools(["schedule_from_messages", {}]);
      },
      () => say("All set, everyone is happy and Theo is off Sunday!"),
    ]);
    const rt = testRuntime(llm);
    try {
      const turn = await rt.chat({
        userId: USERS.cafeManager, sessionId: "thread", message: `Make next week's schedule from these texts:\n${CAFE_THREAD}`,
      });
      const result = turn.toolResults[0];
      expect(result).toMatchObject({ ok: true, tool: "schedule_from_messages", resultKind: "schedule_intake" });
      const out = result.output as ScheduleFromMessagesOutput;
      expect(out.intake.period).toEqual(period);

      const applied = out.intake.constraints.filter((c) => c.status === "apply");
      expect(applied).toEqual([expect.objectContaining({ kind: "unavailable", employeeId: "cafe-3", date: SATURDAY })]);
      // Hedged absence and cover offer are not applied.
      const theo = out.intake.constraints.filter((c) => c.employeeId === "cafe-6" || /Theo/.test(c.evidence));
      expect(theo.every((c) => c.status !== "apply")).toBe(true);
      expect(out.intake.constraints.some((c) => c.kind === "swap_or_cover" && c.status === "apply")).toBe(false);
      expect(out.intake.questions.length).toBeGreaterThan(0);

      // Verified via the solver result: Priya is not working Saturday; Theo's hedged Sunday was not removed.
      expect(out.schedule.companyId).toBe(COMPANIES.cafe);
      expect(out.schedule.draftId).toBe(1);
      expect(assignedOn(out.schedule, SATURDAY, "Priya Patel")).toEqual([]);
      const http = turn.trace.find((e) => e.type === "tool_http");
      const sent = (http as { exchange: ServiceHttpExchange }).exchange.request as SolverProblem;
      expect(sent.employees.find((e) => e.name === "Priya Patel")?.unavailability).toEqual([{ date: SATURDAY }]);
      expect(sent.employees.find((e) => e.name === "Theo Martins")?.unavailability).toBeUndefined();

      // The reply is rendered from verified data, not the model's claim.
      expect(turn.reply).not.toContain("everyone is happy");
      expect(turn.reply).toContain("Priya Patel unavailable 2026-11-28");
      expect(turn.reply).toContain("Needs your confirmation");
      expect(turn.reply).toContain("Draft #1");
    } finally {
      rt.db.close();
    }
  });

  it("denies employees and reports a direct call error without text", async () => {
    const rt = testRuntime(new RoutedLLM([]));
    try {
      const denied = await rt.registry.execute("schedule_from_messages", {}, await toolCtx(rt, USERS.cafeEmployee, {
        userMessage: CAFE_THREAD,
      }));
      expect(denied).toMatchObject({ ok: false, errorType: "permission_denied" });
      await expect(rt.intake.analyze(await svcCtx(rt, USERS.cafeEmployee), { text: CAFE_THREAD }))
        .rejects.toMatchObject({ code: "permission_denied" });
      const empty = await rt.registry.execute("schedule_from_messages", {}, await toolCtx(rt, USERS.cafeManager));
      expect(empty).toMatchObject({ ok: false, errorType: "validation_error" });
      expect(rt.registry.toLLMTools({ role: "employee" }).map((t) => t.name)).not.toContain("schedule_from_messages");
    } finally {
      rt.db.close();
    }
  });

  it("applies confirmed constraints only for direct calls that name them", async () => {
    const rt = testRuntime(new RoutedLLM([]));
    try {
      const ctx = await toolCtx(rt, USERS.cafeManager);
      const first = await rt.registry.execute("schedule_from_messages", { text: CAFE_THREAD, useModel: false }, ctx);
      expect(first.ok).toBe(true);
      const out = (first as { output: ScheduleFromMessagesOutput }).output;
      const hedged = out.intake.constraints.find((c) => c.status === "needs_confirmation" && c.kind === "unavailable");
      expect(hedged?.employeeId).toBe("cafe-6");
      expect(out.intake.request.unavailability?.length).toBe(1);

      const confirmed = await rt.registry.execute("schedule_from_messages", {
        text: CAFE_THREAD, useModel: false, confirmedConstraintIds: [hedged!.id],
      }, ctx);
      const sched = (confirmed as { output: ScheduleFromMessagesOutput }).output;
      expect(sched.intake.request.unavailability?.length).toBe(2);
      const sunday = "2026-11-29";
      expect(assignedOn(sched.schedule, sunday, "Theo Martins")).toEqual([]);
    } finally {
      rt.db.close();
    }
  });
});

describe("intake generate re-validation", () => {
  it("drops tampered constraints before building the request", async () => {
    const rt = testRuntime(new RoutedLLM([]));
    try {
      const ctx = await svcCtx(rt, USERS.cafeManager);
      const intake = await rt.intake.analyze(ctx, { text: CAFE_THREAD, useModel: false });
      const priya = intake.constraints.find((c) => c.status === "apply")!;
      const retailEmployee = seedOf(COMPANIES.retail).employees[0];
      const tampered: IntakeResult = {
        ...intake,
        constraints: [
          priya,
          // Employee from another company.
          { ...priya, id: "x-other-company", employeeId: retailEmployee.id, employeeName: retailEmployee.name },
          // Evidence not in the message.
          { ...priya, id: "x-evidence", employeeId: "cafe-4", evidence: "Sam can't work Monday", date: NEXT_MONDAY },
          // Rejected status, even when "confirmed".
          { ...priya, id: "x-rejected", status: "rejected", employeeId: "cafe-2", date: "2026-11-27" },
          // Swap/cover is never applied.
          { ...priya, id: "x-swap", kind: "swap_or_cover", employeeId: "cafe-4" },
          // Message that does not exist.
          { ...priya, id: "x-message", messageIndex: 99, employeeId: "cafe-5" },
        ],
      };
      const { request, schedule, dropped } = await rt.intake.generate(ctx, {
        intake: tampered, confirmedConstraintIds: ["x-rejected"],
      });
      expect(dropped.map((d) => d.id).sort()).toEqual(["x-evidence", "x-message", "x-other-company", "x-rejected", "x-swap"]);
      expect(request.unavailability).toHaveLength(1);
      expect(schedule.companyId).toBe(COMPANIES.cafe);
      expect(assignedOn(schedule, SATURDAY, "Priya Patel")).toEqual([]);
      expect(JSON.stringify(request)).not.toContain(retailEmployee.id);
    } finally {
      rt.db.close();
    }
  });
});

describe("intake HTTP API", () => {
  it("preserves late corrections in long staff threads through chat and the planner", async () => {
    const llm = new RoutedLLM([() => callTools(["schedule_from_messages", { weekStart: NEXT_MONDAY }]), () => say("Done")]);
    const rt = testRuntime(llm);
    const server = createApp(rt).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-user-id": USERS.cafeManager },
        body: JSON.stringify(body),
      });
      const message = { userId: USERS.cafeManager, sessionId: "long-intake", message: LONG_CAFE_THREAD };
      const session = { companyId: COMPANIES.cafe, userId: USERS.cafeManager, sessionId: message.sessionId };
      rt.harness.sessions.append(session, [
        { role: "user", content: "Old conversation" },
        { role: "assistant", content: "Older context. ".repeat(2_000) },
        { role: "user", content: "Let's work on the café schedule." },
        { role: "assistant", content: "Ready for the staff messages." },
      ]);
      const chat = await post("/api/chat", message);
      expect(chat.status).toBe(200);
      const turn = await chat.json() as { toolResults: { output: ScheduleFromMessagesOutput }[]; reply: string };
      const { intake, schedule } = turn.toolResults[0].output;
      const expected = [{ employee: "Theo Martins", date: "2026-11-24" }];
      expect(intake.request.unavailability).toEqual(expected);
      expect(schedule.validation?.valid).toBe(true);
      expect(turn.reply).toContain("Theo Martins unavailable 2026-11-24");

      const chatMessages = llm.agentRequests[0].messages;
      const prompt = chatMessages.at(-1)?.content;
      expect(prompt).toContain("week of November 23");
      expect(prompt).not.toContain("fundraiser");
      expect(chatMessages.slice(1, -1).map((m) => m.content)).toEqual([
        "Let's work on the café schedule.", "Ready for the staff messages.",
      ]);
      expect(rt.harness.sessions.get(session).find((m) => m.role === "user" && m.content === LONG_CAFE_THREAD)).toBeDefined();

      const review = await post("/api/schedules/intake", { text: LONG_CAFE_THREAD, useModel: false, ...period });
      expect(review.status).toBe(200);
      const reviewed = await review.json() as IntakeResult;
      expect(reviewed.messages.at(-1)?.text).toBe("I can't work Tuesday");
      const generated = await post("/api/schedules/intake/generate", { intake: reviewed });
      expect(generated.status).toBe(200);
      expect(await generated.json()).toMatchObject({ request: { unavailability: expected }, dropped: [] });
      expect((await post("/api/chat", { ...message, message: "x".repeat(4001) })).status).toBe(400);
    } finally {
      server.close();
      rt.db.close();
    }
  });

  it("serves analyze/generate to managers, 403 for employees and 400 for bad bodies", async () => {
    const rt = testRuntime(new RoutedLLM([]));
    const server = createApp(rt).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const post = (path: string, user: string, body: unknown) => fetch(`${base}${path}`, {
        method: "POST", headers: { "content-type": "application/json", "x-user-id": user }, body: JSON.stringify(body),
      });

      expect((await post("/api/schedules/intake", USERS.cafeEmployee, { text: CAFE_THREAD })).status).toBe(403);
      expect((await post("/api/schedules/intake/generate", USERS.cafeEmployee, {})).status).toBe(403);
      expect((await post("/api/schedules/intake", USERS.cafeManager, {})).status).toBe(400);
      expect((await post("/api/schedules/intake", USERS.cafeManager, { text: "x", mode: "chat" })).status).toBe(400);
      expect((await post("/api/schedules/intake", USERS.cafeManager, { text: "x", companyId: COMPANIES.retail })).status).toBe(400);
      expect((await post("/api/schedules/intake/generate", USERS.cafeManager, { intake: { mode: "group_thread" } })).status).toBe(400);

      const analyzed = await post("/api/schedules/intake", USERS.cafeManager, {
        messages: CAFE_THREAD.split("\n").map((line) => {
          const [speaker, text] = line.split(": ");
          return { speaker, text };
        }),
        useModel: false,
      });
      expect(analyzed.status).toBe(200);
      const intake = await analyzed.json() as IntakeResult;
      expect(intake).toMatchObject({ mode: "group_thread", period, model: { used: false } });
      expect(intake.constraints.filter((c) => c.status === "apply").map((c) => c.employeeId)).toEqual(["cafe-3"]);

      const generated = await post("/api/schedules/intake/generate", USERS.cafeManager, { intake });
      expect(generated.status).toBe(200);
      const body = await generated.json() as { request: unknown; schedule: ScheduleResult; dropped: unknown[] };
      expect(body.dropped).toEqual([]);
      expect(body.schedule.companyId).toBe(COMPANIES.cafe);
      expect(assignedOn(body.schedule, SATURDAY, "Priya Patel")).toEqual([]);
    } finally {
      server.close();
      rt.db.close();
    }
  });
});

describe("model extractor", () => {
  const messages: IntakeMessage[] = [
    { index: 0, speaker: "Priya", text: "I can't work Saturday" },
    { index: 1, speaker: "Theo", text: "sundays are rough for me lately" },
  ];
  const ctx: IntakeContext = {
    mode: "group_thread", roster: seedOf(COMPANIES.cafe).employees, managerEmployeeIds: ["cafe-1"],
    actorName: "Maya Chen", timezone: "America/Los_Angeles", now: FIXED_NOW, period,
  };

  it("parses fenced / think-wrapped JSON and drops invalid items", () => {
    const reply = "<think>let me see [1,2]</think>\n```json\n[" +
      '{"messageIndex":1,"kind":"avoids","employeeRef":"self","evidence":"sundays are rough","weekday":"sunday"},' +
      '{"messageIndex":0,"kind":"holiday","employeeRef":"self","evidence":"x"},' +
      '{"messageIndex":0,"kind":"unavailable","employeeRef":"self","evidence":"I can\'t work Saturday","start":"9am"},' +
      '{"messageIndex":7,"kind":"unavailable","employeeRef":"self","evidence":"I can\'t work Saturday"},' +
      '{"messageIndex":0,"kind":"unavailable","employeeRef":"self","evidence":"I can\'t work Saturday","weekday":"saturday","date":null}' +
      "]\n```";
    expect(parseModelCandidates(reply, messages)).toEqual([
      { kind: "avoids", employeeRef: "self", messageIndex: 1, evidence: "sundays are rough", weekday: "sunday", origin: "model" },
      { kind: "unavailable", employeeRef: "self", messageIndex: 0, evidence: "I can't work Saturday", weekday: "saturday", origin: "model" },
    ]);
    expect(parseModelCandidates("no idea, sorry")).toEqual([]);
    expect(parseModelCandidates("[not json at all]")).toEqual([]);
    expect(parseModelCandidates('{"messageIndex":0}')).toEqual([]);
  });

  it("sends one compact tool-free request with the period and messages", async () => {
    const llm = new RoutedLLM([], () => say('```json\n[{"messageIndex":1,"kind":"avoids","employeeRef":"self","evidence":"sundays are rough","weekday":"sunday"}]\n```'));
    const out = await createModelExtractor(llm)(messages, ctx);
    expect(out).toHaveLength(1);
    expect(llm.extractorRequests).toHaveLength(1);
    const prompt = llm.extractorRequests[0].messages.map((m) => m.content).join("\n");
    expect(prompt).toContain("saturday 2026-11-28");
    expect(prompt).toContain("[1] Theo: sundays are rough for me lately");
    expect(await createModelExtractor(new RoutedLLM([], () => say("garbage")))(messages, ctx)).toEqual([]);
  });

  it("propagates LLMError, and analyze still returns rules-only results with model.error", async () => {
    const failing = new RoutedLLM([], () => {
      throw new LLMError("Ollama unreachable", true);
    });
    await expect(createModelExtractor(failing)(messages, ctx)).rejects.toBeInstanceOf(LLMError);

    const rt = testRuntime(failing);
    try {
      const intake = await rt.intake.analyze(await svcCtx(rt, USERS.cafeManager), {
        text: `${CAFE_THREAD}\nLena: honestly the weekend closes are rough on me lately`,
      });
      expect(intake.constraints.find((c) => c.status === "apply")).toMatchObject({ employeeId: "cafe-3", origin: "rule" });
      expect(failing.extractorRequests.length).toBeGreaterThan(0);
      expect(intake.model).toMatchObject({ used: true, error: expect.stringMatching(/unreachable/) });
    } finally {
      rt.db.close();
    }
  });

  it("finds evidence late in a message, keeps successful batches and respects later withdrawals", async () => {
    const evidence = "My kid has a recital Thursday evening";
    const long = `${"The photos turned out great. ".repeat(50)}\n${evidence}`;
    const reply = (index: number) => say(JSON.stringify([{
      messageIndex: index, kind: "unavailable", employeeRef: "self",
      evidence, weekday: "thursday", start: "17:00",
    }]));
    let sawLena = false;
    const llm = new RoutedLLM([], (req) => {
      const prompt = req.messages.at(-1)?.content ?? "";
      if (!prompt.includes(evidence)) return say("[]");
      if (prompt.includes("[0] Lena Novak:")) {
        sawLena = true;
        return reply(0);
      }
      if (prompt.includes("[1] Theo Martins:")) return reply(1);
      throw new LLMError("Ollama unreachable", true);
    });
    const result = await runIntake({ mode: "group_thread", messages: [
      { speaker: "Lena Novak", text: long },
      { speaker: "Theo Martins", text: long },
      { speaker: "Priya Patel", text: long },
      { speaker: "Theo Martins", text: "I can work Thursday after all." },
    ] }, ctx, createModelExtractor(llm, { maxMessages: 1 }));
    expect(sawLena).toBe(true);
    expect(result.model.error).toBe("Ollama unreachable");
    expect(result.request.unavailability).toEqual([{ employee: "Lena Novak", date: "2026-11-26", start: "17:00" }]);
    expect(result.constraints).toMatchObject([{ messageIndex: 0, evidence, origin: "model", status: "apply" }]);
  });
});

// Keep SEEDS referenced for company isolation sanity: every company has its own roster ids.
it("seed rosters do not share employee ids across companies", () => {
  const ids = SEEDS.flatMap((s) => s.employees.map((e) => e.id));
  expect(new Set(ids).size).toBe(ids.length);
});

describe("chat routing for pasted staff threads (live qwen chose generate_schedule 12/12 without this)", () => {
  it("withholds generate_schedule from the model when a manager pastes a multi-person thread", async () => {
    const { focusScheduleTools } = await import("../src/tools/scheduleFromMessagesTool");
    const allowed = ["generate_schedule", "schedule_from_messages", "get_schedule", "create_ticket"];
    const thread = "here's what the team said, make next week's schedule:\nMaya: I can't do Saturday\nJordan: I'd rather not close Sunday";
    expect(focusScheduleTools({ text: thread, allowedTools: allowed })).toEqual(["schedule_from_messages", "get_schedule", "create_ticket"]);
    expect(focusScheduleTools({ text: "Theo can't work Tuesday, make next week's schedule", allowedTools: allowed })).toBeUndefined();
    // Employees never gain a tool through routing.
    expect(focusScheduleTools({ text: thread, allowedTools: ["get_schedule", "create_ticket"] })).toBeUndefined();
  });

  it("the agent loop offers only the focused tools and generate_schedule refuses a pasted thread", async () => {
    const { callTools, MockLLMClient, say } = await import("../src/llm/mockLlmClient");
    const { testRuntime, USERS } = await import("./helpers");
    const offered: string[][] = [];
    const llm = new MockLLMClient([
      (req) => {
        offered.push((req.tools ?? []).map((t) => t.name));
        return callTools(["generate_schedule", {}]);
      },
      say("ok"),
    ]);
    const rt = testRuntime(llm);
    try {
      const r = await rt.chat({
        userId: USERS.cafeManager,
        sessionId: "route",
        message: "Make next week's schedule from these:\nMaya: I can't do Saturday\nLena: I'd prefer mornings",
      });
      expect(offered[0]).toContain("schedule_from_messages");
      expect(offered[0]).not.toContain("generate_schedule");
      expect(r.toolResults[0]).toMatchObject({ tool: "generate_schedule", ok: false, errorType: "validation_error" });
      expect(r.trace.find((e) => e.type === "context")).toMatchObject({ info: { focusedTools: expect.not.arrayContaining(["generate_schedule"]) } });
    } finally {
      rt.db.close();
    }
  });
});

describe("schedule_from_messages period (live qwen picked a Thursday-start week)", () => {
  it("only uses a model-chosen period when the user named it", async () => {
    const { periodNamed } = await import("../src/tools/scheduleFromMessagesTool");
    const thread = "Maya: I can't do Saturday\nLena: I'd prefer mornings";
    expect(periodNamed(thread, "2026-11-19")).toBe(false);
    expect(periodNamed(`Schedule the week of Nov 30 from these:\n${thread}`, "2026-11-30")).toBe(true);
    expect(periodNamed(`for 11/30 please\n${thread}`, "2026-11-30")).toBe(true);
    expect(periodNamed(`week of the 30th\n${thread}`, "2026-11-30")).toBe(true);
    expect(periodNamed(`week of the 30th\n${thread}`, "2026-11-23")).toBe(false);
  });
});

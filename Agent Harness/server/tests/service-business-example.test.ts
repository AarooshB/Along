/** Opt-in onboarding fixture. Load via companiesDir exactly as a separate playground would. */
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyContactOverrides } from "../src/bootstrap";
import { buildWeekShifts, loadCompanySeeds } from "../src/local/seeds";
import { callTools, MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import type { ScheduleFromMessagesOutput } from "../src/tools/scheduleFromMessagesTool";
import { NEXT_MONDAY, filledPositions, findViolations, testRuntime, toolCtx, type TestRuntime } from "./helpers";

const companiesDir = resolve("examples/service-business/companies");
const phones = { nia: "+15035550101", sam: "+15035550102", manager: "+15035550103" };
const simulatorContacts = Object.entries(phones).map(([id, number]) => `${number}=willow-${id}`).join(",");

describe("Willow Bike Service starter", () => {
  let runtime: TestRuntime;
  let model: MockLLMClient;
  let script: ScriptStep[];
  beforeEach(() => {
    script = [];
    model = new MockLLMClient(script);
    runtime = testRuntime(model, { memoryAutoConsolidate: false, config: { companiesDir, scheduleIntake: { useModel: false } } });
  });
  afterEach(() => runtime.db.close());

  const simulate = (id: string, sender: keyof typeof phones, text: string, chatType: "dm" | "group" = "group") =>
    runtime.imessage.handle({
      sender: phones[sender], text, messageId: id, chatType,
      conversationId: chatType === "dm" ? `demo-${sender}` : "demo-team",
    });

  it("loads one fictional business, five scoped identities and no channels", async () => {
    const seeds = loadCompanySeeds(companiesDir);
    expect(seeds).toHaveLength(1);
    const [seed] = seeds;
    expect(seed.profile).toMatchObject({ companyId: "willow-bikes", dataClassification: "fictional_demo" });
    expect(seed.profile.locations.every((l) => !l.phone)).toBe(true);
    expect(await runtime.local!.directory.listContacts(seed.profile.companyId)).toEqual([]);
    expect(await runtime.local!.directory.resolve("cafe-manager")).toBeNull();
    for (const [employeeId, level] of Object.entries({ owner: "owner", manager: "manager", nia: "lead", leo: "staff", sam: "staff" })) {
      expect(await runtime.resolveActor(`willow-${employeeId}`)).toMatchObject({ employeeId, companyId: "willow-bikes", level });
    }
    const staff = await toolCtx(runtime, "willow-sam");
    const result = await runtime.registry.execute("get_company_profile", { topic: "refunds" }, staff);
    expect(result.ok && result.modelContent).toContain("14 days");
    expect(await runtime.registry.execute("generate_schedule", {}, staff)).toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(model.callCount).toBe(0);
  });

  it("covers nine shifts while respecting Nia's Friday and asking about Sam's Saturday", async () => {
    const seed = loadCompanySeeds(companiesDir)[0];
    const result = await runtime.registry.execute("schedule_from_messages", {
      weekStart: NEXT_MONDAY, text: "Nia: I can't work Friday\nSam: I might need Saturday off",
    }, await toolCtx(runtime, "willow-manager"));
    if (!result.ok) throw new Error(result.message);
    const { schedule, intake } = result.output as ScheduleFromMessagesOutput;
    expect(intake.request.unavailability).toEqual([{ employee: "Nia Gomez", date: "2026-11-27" }]);
    expect(intake.questions).toHaveLength(1);
    expect(intake.questions[0].text).toContain("Sam");
    const shifts = buildWeekShifts(seed.shiftTemplates, NEXT_MONDAY);
    expect(shifts).toHaveLength(9);
    expect(schedule).toMatchObject({ draftStatus: "complete", feasible: true, validation: { valid: true, complete: true } });
    expect(filledPositions(schedule)).toBe(19);
    expect(findViolations(seed.employees, shifts, schedule)).toEqual([]);
    expect(schedule.assignments.filter((a) => a.date === "2026-11-27").flatMap((a) => a.employeeIds)).not.toContain("nia");
    expect(model.callCount).toBe(0);
  });

  it("answers a specific group shift question without posting coworkers' other shifts or private notes", async () => {
    applyContactOverrides(runtime.local!.directory, simulatorContacts);
    const draft = await runtime.registry.execute("schedule_from_messages", {
      weekStart: NEXT_MONDAY, text: "Nia: I can't work Friday, I have a private appointment",
    }, await toolCtx(runtime, "willow-manager"));
    if (!draft.ok) throw new Error(draft.message);
    const mine = await simulate("mine", "nia", "@Along what is my schedule?");
    expect(mine.reply).toMatch(/You're on:/);
    expect(mine.reply).not.toMatch(/Nov 27|appointment|Sam|Kit|Nia|June|Leo/i);
    const team = await simulate("team", "sam", "Who is working next Friday?");
    expect(team.reply).toMatch(/Fri Nov 27/);
    expect(team.reply).not.toMatch(/Nov (?:23|24|25|26|28)|Gomez|Park|Navarro|Brooks|Ahmed|Nia|appointment/i);
    const start = await simulate("start", "sam", "@Along who starts at 1pm on next Friday?");
    expect(start.reply).toMatch(/Fri Nov 27 1pm/);
    expect(start.reply).not.toMatch(/8:45|Nia|appointment/);
    const noon = await simulate("lunch", "sam", "@Along who is working at noon on next Friday?");
    expect(noon.reply).toMatch(/Fri Nov 27 8:45am/);
    expect(noon.reply).not.toMatch(/1pm|Nia|appointment/);
    expect((await simulate("all", "manager", "@Along show the whole schedule")).reply).toMatch(/DM me/);
    expect((await simulate("unknown", "sam", "Who is working today?")).reply).toBeNull();
    expect(model.callCount).toBe(0);
  });

  it("reports a Friday coverage gap when both Nia and Kit are out", async () => {
    const result = await runtime.registry.execute("schedule_from_messages", {
      weekStart: NEXT_MONDAY, text: "Nia: I can't work Friday\nSam: I might need Saturday off\nKit: I can't work Friday",
    }, await toolCtx(runtime, "willow-manager"));
    if (!result.ok) throw new Error(result.message);
    const { schedule } = result.output as ScheduleFromMessagesOutput;
    expect(schedule.feasible).toBe(false);
    expect(schedule.unfilledShifts).toContainEqual(expect.objectContaining({ date: "2026-11-27" }));
    expect(model.callCount).toBe(0);
  });

  it("acknowledges a private restriction, deduplicates a retry and remembers the correction", async () => {
    applyContactOverrides(runtime.local!.directory, simulatorContacts);
    const absence = () => simulate("a", "nia", "I can't work next Friday", "dm");
    const result = await absence();
    expect(result.route).toBe("staff_text_ack");
    expect(result.reply).toMatch(/Friday/i);
    expect((await absence()).staffText?.duplicate).toBe(true);
    const correction = await simulate("b", "nia", "Actually I can work next Friday after all", "dm");
    expect(correction.route).toBe("staff_text_ack");
    expect(runtime.staffTexts.list("willow-bikes")).toHaveLength(2);
    await runtime.memory!.consolidate("willow-bikes");
    const prior = await runtime.registry.execute("search_memory", { query: "Nia Friday" }, await toolCtx(runtime, "willow-manager"));
    expect(prior.ok && prior.modelContent).toContain("corrected");
    const other = await runtime.registry.execute("search_memory", { query: "Nia Friday" }, await toolCtx(runtime, "willow-sam"));
    expect(other.ok && JSON.parse(other.modelContent)).toMatchObject({ found: false });
    expect(model.callCount).toBe(0);
  });

  it("quietly records group availability and answers a Saturday hours question from the shop profile", async () => {
    applyContactOverrides(runtime.local!.directory, simulatorContacts);
    expect(await simulate("a", "sam", "I can't work next Saturday")).toMatchObject({
      route: "group_observed", reply: null, staffText: { recorded: true },
    });
    const hours = await simulate("b", "manager", "What time do we open on Saturday?");
    expect(hours.reply).toMatch(/9am.*2pm/i);
    expect(runtime.staffTexts.list("willow-bikes")).toMatchObject([{ employeeId: "sam", chatType: "group" }]);
    expect(model.callCount).toBe(0);
  });

  it("lets a manager retrieve group evidence without exposing a private absence in the prompt or search", async () => {
    applyContactOverrides(runtime.local!.directory, simulatorContacts);
    script.push(callTools(["search_memory", { query: "Friday" }]), say("The wheel gauge is in the blue crate."));
    await simulate("a", "nia", "I can't work next Friday", "dm");
    await simulate("b", "sam", "The wheel gauge for Friday is in the blue crate");
    await runtime.memory!.consolidate("willow-bikes");
    const result = await simulate("c", "manager", "Along, what did Sam say about Friday?");
    expect(result.turn?.toolResults).toMatchObject([{ tool: "search_memory", ok: true }]);
    expect(JSON.stringify(result.turn?.toolResults)).toContain("blue crate");
    expect(JSON.stringify(model.requests)).toContain("blue crate");
    expect(JSON.stringify([model.requests, result.turn?.toolResults])).not.toMatch(/can't work next Friday|unavailable friday/i);
    expect(model.callCount).toBe(2);
    expect(runtime.db.prepare("SELECT COUNT(*) AS n FROM outbox").get()).toEqual({ n: 0 });
  });
});

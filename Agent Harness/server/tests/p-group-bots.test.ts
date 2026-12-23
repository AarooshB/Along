/**
 * Category P: personal assistants in a group chat. Each person in a staff group has their own
 * assistant; the assistants negotiate shift coverage in code (no model), commit a person only on
 * that person's YES, and change the schedule only on a manager's APPROVE.
 *
 * Crunch Tutor draft for 2026-11-16..22 (real CP-SAT solver, fixed seed data):
 *   Thu 11-19: Lucas, Noah, Priya, Ava · Fri 11-20: Ava, Noah, Emma, Maya
 *   Hours: Maya 18, Jordan 18, Priya 18, Lucas 20 (max 25 each)
 */
import { beforeEach, describe, expect, it } from "vitest";
import { parseAnswer, MAX_LINES_PER_TURN } from "../src/bots";
import type { ImessageInbound, ImessageOutcome } from "../src/channels/imessageGateway";
import { MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { COMPANIES, FIXED_NOW, svcCtx, testRuntime, USERS, type TestRuntime } from "./helpers";

const P = {
  alex: "+13105550401", // crunch-manager (Owner/Manager)
  maya: "+13105550403", // crunch-employee (Tutor)
  jordan: "+13105550404",
  priya: "+13105550405",
  lucas: "+13105550406",
  cafePriya: "+13105550103", // another company
};
const GROUP = "space-crunch-staff";
const SENT = new Date(FIXED_NOW.getTime() - 5 * 60_000).toISOString();

let n = 0;
const msg = (sender: string, text: string, extra: Partial<ImessageInbound> = {}): ImessageInbound => ({
  conversationId: GROUP, messageId: `g-${++n}`, sender, text, sentAt: SENT, chatType: "group", ...extra,
});

let rt: TestRuntime;
let llm: MockLLMClient;
/** The mock model's script; a test appends the replies it expects to be asked for. */
let script: ScriptStep[];
const send = (sender: string, text: string, extra: Partial<ImessageInbound> = {}) => rt.imessage.handle(msg(sender, text, extra));
const lines = (o: ImessageOutcome) => o.messages?.map((m) => m.text) ?? [];

async function setup(members: string[] = [P.alex, P.maya, P.jordan, P.priya, P.lucas]) {
  script = [];
  llm = new MockLLMClient(script);
  rt = testRuntime(llm, { config: { scheduleIntake: { useModel: false } } });
  const result = await rt.services.scheduling.generateSchedule(await svcCtx(rt, USERS.crunchManager), { weekStart: "2026-11-16" });
  expect(result.draftId).toBeTypeOf("number");
  for (const phone of members) {
    const hi = await send(phone, "hey all");
    expect(hi.route).toBe("group_observed");
  }
}

const fridayDraft = async () =>
  (await rt.services.scheduling.getDraft(await svcCtx(rt, USERS.crunchManager)))!.result.assignments.find((a) => a.date === "2026-11-20")!;

describe("P answers", () => {
  it("reads yes, no, approve and numbers, and ignores hedged or long replies", () => {
    for (const t of ["yes", "Yes!", "yep i can", "sure", "I can take it", "ok", "approve", "Approved 👍", "go ahead"]) expect(parseAnswer(t)).toEqual({ kind: "yes" });
    for (const t of ["no", "nope", "sorry, can't", "I can't", "reject", "no sorry"]) expect(parseAnswer(t)).toEqual({ kind: "no" });
    expect(parseAnswer("2")).toEqual({ kind: "number", n: 2 });
    for (const t of ["yes but only until 7", "maybe", "yes if Sam can do Saturday", "what time does it start on friday though?"]) {
      expect(parseAnswer(t)).toBeUndefined();
    }
  });
});

describe("P coverage negotiation", () => {
  beforeEach(async () => setup());

  it("asks the other assistants, gets Priya's YES and Alex's APPROVE, then changes the schedule", async () => {
    const ask = await send(P.maya, "can't make Friday, can someone cover?");
    expect(ask.route).toBe("group_bots");
    expect(lines(ask)).toEqual([
      "Maya's assistant: Maya can't make Fri Nov 20, 3pm–9pm (Weekday sessions). Checking who can cover.",
      "Priya's assistant: Priya is free then and can cover it.",
      "Jordan's assistant: Jordan isn't available then.",
      "Lucas's assistant: Lucas would go over their hours for the week.",
      "Maya's assistant: Priya, can you cover Fri Nov 20, 3pm–9pm for Maya? Reply YES or NO.",
    ]);
    expect(ask.reply).toBe(lines(ask).join("\n\n"));
    expect(llm.callCount).toBe(0);
    // Maya's unavailability is still saved for the next schedule run.
    expect(rt.staffTexts.list(COMPANIES.crunch).map((t) => t.text)).toContain("can't make Friday, can someone cover?");

    // Someone who wasn't asked can't accept for Priya.
    const jordanYes = await send(P.jordan, "yes");
    expect(jordanYes).toMatchObject({ route: "group_observed", reply: null });

    const priyaYes = await send(P.priya, "yes");
    expect(lines(priyaYes)).toEqual([
      "Priya's assistant: Priya can cover Fri Nov 20, 3pm–9pm for Maya.",
      "Maya's assistant: Alex, OK for Priya to cover Maya's Fri Nov 20, 3pm–9pm? Reply APPROVE or NO.",
    ]);
    // Nothing changes before the manager approves.
    expect((await fridayDraft()).employeeIds).toContain("ct-t1");

    // A staff member can't approve.
    expect((await send(P.maya, "approve")).route).not.toBe("group_bots");

    const approved = await send(P.alex, "approve");
    expect(lines(approved)).toEqual(["Alex's assistant: Approved. Priya now has Fri Nov 20, 3pm–9pm, and Maya is off."]);
    const friday = await fridayDraft();
    expect(friday.employeeIds).toContain("ct-t3");
    expect(friday.employeeIds).not.toContain("ct-t1");
    expect(friday.employeeNames).toContain("Priya Shah");
    const draft = (await rt.services.scheduling.getDraft(await svcCtx(rt, USERS.crunchManager)))!;
    expect(draft.result.hoursByEmployee.find((h) => h.employeeId === "ct-t3")?.hours).toBe(24);

    // The same read the agent and the manager's "who's working" answers use.
    const read = await rt.registry.execute("get_schedule", {}, { sessionId: "t", now: FIXED_NOW, actor: await rt.resolveActor(USERS.crunchManager), source: "direct" });
    expect(read.ok && JSON.stringify(read.output)).toContain("Priya Shah");

    const coverage = rt.groupBots!.store.coverages(COMPANIES.crunch, GROUP);
    expect(coverage).toMatchObject([{ status: "applied", candidateEmployeeId: "ct-t3", requesterEmployeeId: "ct-t1" }]);
    expect(rt.groupBots!.store.openPrompts(COMPANIES.crunch, GROUP)).toEqual([]);
    // Every line is in the protocol log, typed.
    expect(rt.groupBots!.store.botMessages(COMPANIES.crunch, GROUP).map((m) => m.kind)).toEqual([
      "coverage_request", "availability_answer", "availability_answer", "availability_answer", "confirm_request",
      "person_confirmed", "approval_request", "approved",
    ]);
  });

  it("asks the next person when someone says no, and hands it to the manager when nobody is left", async () => {
    const ask = await send(P.priya, "I can't work thursday, can anyone cover me?");
    expect(lines(ask).at(-1)).toBe("Priya's assistant: Jordan, can you cover Thu Nov 19, 3pm–9pm for Priya? Reply YES or NO.");
    const no = await send(P.jordan, "sorry, can't");
    expect(lines(no)).toEqual([
      "Jordan's assistant: Jordan can't take it.",
      "Priya's assistant: Maya, can you cover Thu Nov 19, 3pm–9pm for Priya? Reply YES or NO.",
    ]);
    const no2 = await send(P.maya, "no");
    expect(lines(no2)).toEqual([
      "Maya's assistant: Maya can't take it.",
      "Priya's assistant: Nobody here can cover Thu Nov 19, 3pm–9pm for Priya. Alex, this one needs you.",
    ]);
    expect(rt.groupBots!.store.coverages(COMPANIES.crunch, GROUP)[0].status).toBe("declined_all");
  });

  it("a manager's NO leaves the schedule as it was", async () => {
    await send(P.maya, "can't make Friday, can someone cover?");
    await send(P.priya, "yes");
    const no = await send(P.alex, "no");
    expect(lines(no)).toEqual(["Alex's assistant: Not approved. Maya, you're still on Fri Nov 20, 3pm–9pm. Talk to your manager if that's a problem."]);
    expect((await fridayDraft()).employeeIds).toContain("ct-t1");
  });

  it("lets the requester withdraw, which closes what the assistants asked", async () => {
    await send(P.maya, "can't make Friday, can someone cover?");
    const back = await send(P.maya, "never mind, I can make it");
    expect(lines(back)).toEqual(["Maya's assistant: OK, Maya is keeping Fri Nov 20, 3pm–9pm. Request withdrawn."]);
    expect((await send(P.priya, "yes")).route).toBe("group_observed");
    expect(rt.groupBots!.store.coverages(COMPANIES.crunch, GROUP)[0].status).toBe("cancelled");
  });

  // Live run 2026-12-23: "never mind" after nobody could cover got no reply, and the manager still
  // thought the shift needed them.
  it("lets the requester withdraw after nobody could cover", async () => {
    await send(P.priya, "I can't work thursday, can anyone cover me?");
    await send(P.jordan, "no");
    const none = await send(P.maya, "no");
    expect(lines(none).at(-1)).toContain("Alex, this one needs you.");
    const back = await send(P.priya, "never mind, I can make it");
    expect(lines(back)).toEqual(["Priya's assistant: OK, Priya is keeping Thu Nov 19, 3pm–9pm. Request withdrawn."]);
    expect(rt.groupBots!.store.coverages(COMPANIES.crunch, GROUP)[0].status).toBe("cancelled");
    expect((await send(P.priya, "never mind")).route).not.toBe("group_bots");
  });

  it("asks which one when a manager has two approvals waiting", async () => {
    await send(P.maya, "can't make Friday, can someone cover?");
    await send(P.priya, "yes");
    await send(P.priya, "I can't work thursday, can anyone cover me?");
    await send(P.jordan, "yes");
    const which = await send(P.alex, "approve");
    expect(lines(which)).toEqual([
      "Alex's assistant: Which one? Reply with the number.\n1) Priya covering Maya's Fri Nov 20, 3pm–9pm\n2) Jordan covering Priya's Thu Nov 19, 3pm–9pm",
    ]);
    const second = await send(P.alex, "2");
    expect(lines(second)).toEqual(["Alex's assistant: Approved. Jordan now has Thu Nov 19, 3pm–9pm, and Priya is off."]);
    const statuses = rt.groupBots!.store.coverages(COMPANIES.crunch, GROUP).map((c) => c.status);
    expect(statuses).toEqual(["awaiting_manager", "applied"]);
  });

  it("answers a redelivered text with the same lines and starts nothing twice", async () => {
    const m = msg(P.maya, "can't make Friday, can someone cover?");
    const first = await rt.imessage.handle(m);
    const again = await rt.imessage.handle(m);
    expect(again.reply).toBe(first.reply);
    expect(rt.groupBots!.store.coverages(COMPANIES.crunch, GROUP)).toHaveLength(1);
    expect(rt.groupBots!.store.openPrompts(COMPANIES.crunch, GROUP)).toHaveLength(1);
  });

  it("says when the person isn't on the schedule that day", async () => {
    const out = await send(P.jordan, "can someone cover my friday shift?");
    expect(lines(out)).toEqual(["Jordan's assistant: I don't see Jordan on the schedule on Friday, so there's nothing to cover."]);
    expect(rt.groupBots!.store.coverages(COMPANIES.crunch, GROUP)).toEqual([]);
  });

  it("keeps lines per text within the cap", async () => {
    const out = await send(P.maya, "can't make Friday, can someone cover?");
    expect(out.messages!.length).toBeLessThanOrEqual(MAX_LINES_PER_TURN);
  });
});

describe("P privacy and isolation", () => {
  beforeEach(async () => setup());

  it("uses what someone said in a DM without repeating it in the group", async () => {
    await rt.imessage.handle({ conversationId: "dm-priya", messageId: "dm-1", sender: P.priya, text: "I can't work Friday, family thing", sentAt: SENT });
    const ask = await send(P.maya, "can't make Friday, can someone cover?");
    expect(lines(ask)).toContain("Priya's assistant: Priya isn't available then.");
    expect(ask.reply).not.toMatch(/family|DM|said/i);
    expect(lines(ask).at(-1)).toBe("Maya's assistant: Nobody here can cover Fri Nov 20, 3pm–9pm for Maya. Alex, this one needs you.");
  });

  it("asks someone who only might be free, and says so", async () => {
    await rt.imessage.handle({ conversationId: "dm-priya", messageId: "dm-2", sender: P.priya, text: "I might not be able to do Friday", sentAt: SENT });
    const ask = await send(P.maya, "can't make Friday, can someone cover?");
    expect(lines(ask)).toContain("Priya's assistant: Priya might be free then, but would need to check.");
    expect(lines(ask).at(-1)).toBe("Maya's assistant: Priya, can you cover Fri Nov 20, 3pm–9pm for Maya? Reply YES or NO.");
  });

  it("ignores another company's number in the same chat", async () => {
    await send(P.maya, "can't make Friday, can someone cover?");
    const other = await send(P.cafePriya, "yes");
    expect(other.route).not.toBe("group_bots");
    expect(rt.groupBots!.store.openPrompts(COMPANIES.crunch, GROUP)).toHaveLength(1);
    expect(rt.groupBots!.store.members(COMPANIES.cafe, GROUP).map((m) => m.userId)).toEqual([`staff:${COMPANIES.cafe}:cafe-3`]);
    expect(rt.groupBots!.store.coverages(COMPANIES.cafe, GROUP)).toEqual([]);
  });

  it("adds reported participants only when they belong to the sender's company", async () => {
    const before = rt.groupBots!.store.members(COMPANIES.crunch, GROUP).length;
    await send(P.maya, "morning!", { participants: ["+13105550409", P.cafePriya, "not-a-phone"] });
    const members = rt.groupBots!.store.members(COMPANIES.crunch, GROUP);
    expect(members).toHaveLength(before + 1);
    expect(members.map((m) => m.employeeId)).toContain("ct-t7");
  });
});

describe("P asking an assistant directly", () => {
  beforeEach(async () => setup());

  it("shares only whether someone is free on a day", async () => {
    const sat = await send(P.maya, "Jordan's assistant, is Jordan free Saturday?");
    expect(lines(sat)).toEqual(["Jordan's assistant: Jordan isn't scheduled Sat Nov 21 and is usually available 9am–5pm."]);
    const fri = await send(P.maya, "Jordan's assistant, what about Friday?");
    expect(lines(fri)).toEqual(["Jordan's assistant: Jordan isn't available Fri Nov 20."]);
    const working = await send(P.jordan, "Maya's assistant, is she on tomorrow?");
    expect(lines(working)).toEqual(["Maya's assistant: Maya isn't scheduled Thu Nov 19 and is usually available 3pm–9pm."]);
    const vague = await send(P.maya, "Priya's assistant, what's Priya up to?");
    expect(lines(vague)).toEqual(["Priya's assistant: I only share when Priya is free. Ask about a day, like “Priya's assistant, is Priya free Friday?”"]);
    expect(llm.callCount).toBe(0);
  });

  it("runs your own assistant as you, through the agent loop", async () => {
    script.push(say("You're on Tue, Wed and Fri this week, 3–9pm."));
    const out = await send(P.maya, "Maya's assistant, when am I working this week?");
    expect(lines(out)).toEqual(["Maya's assistant: You're on Tue, Wed and Fri this week, 3–9pm."]);
    expect(llm.callCount).toBe(1);
  });

  it("can be switched off, and a switched-off assistant doesn't weigh in", async () => {
    const off = await send(P.lucas, "turn off my assistant");
    expect(lines(off)).toEqual(["Lucas's assistant: OK, I'll stay quiet for Lucas in this chat."]);
    // Only a manager can switch off someone else's.
    expect((await send(P.maya, "turn off Jordan's assistant")).route).not.toBe("group_bots");
    const ask = await send(P.maya, "can't make Friday, can someone cover?");
    expect(ask.reply).not.toContain("Lucas");
    expect(ask.reply).toContain("Jordan's assistant");
  });

  it("records each assistant line in the group transcript under its speaker", async () => {
    await send(P.maya, "can't make Friday, can someone cover?");
    const transcript = rt.memory!.transcript.list(COMPANIES.crunch, GROUP);
    const speakers = transcript.filter((m) => m.senderKind === "assistant").map((m) => m.senderName);
    expect(speakers).toEqual(["Maya's assistant", "Priya's assistant", "Jordan's assistant", "Lucas's assistant", "Maya's assistant"]);
  });
});

/**
 * T: misreadings the real model (qwen3.5:4b) made in the 2026-12-27 live run. The scripted acts below are
 * what it actually returned; the code around it has to do the sensible thing anyway.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImessageOutcome } from "../src/channels/imessageGateway";
import type { ScheduleDraft } from "../src/contracts";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { offerResearch } from "../src/tools/externalRouting";
import type { Act, Understanding } from "../src/understanding/types";
import { COMPANIES, testRuntime, type TestRuntime } from "./helpers";

const ALEX = "+13105550401", JAMIE = "+13105550402", MAYA = "+13105550403", JORDAN = "+13105550404";
const act = (a: Partial<Act> & Pick<Act, "intent">): Act => ({ person: "", text: "", answer: "none", task: "", change: "none", due: "", ...a });
const other = [act({ intent: "other" })];
let rt: TestRuntime;
let llm: MockLLMClient;
let n = 0;
afterEach(() => rt?.db.close());
function start(replies: string[] = []) {
  const queue: Understanding[] = [];
  llm = new MockLLMClient(replies.map((r) => say(r)));
  rt = testRuntime(llm, { config: { scheduleIntake: { useModel: false } } as never, interpreter: { interpret: async () => queue.shift() ?? null } });
  return async (sender: string, text: string, acts?: Act[], topic: Understanding["topic"] = "chat"): Promise<ImessageOutcome> => {
    // A deterministic reply may not need the interpreter. Readings belong to this text only.
    queue.length = 0;
    if (acts) queue.push({ acts, topic });
    return rt.imessage.handle({ conversationId: `dm-${sender}`, messageId: `t${++n}`, sender, text, chatType: "dm" });
  };
}
const tickets = () => rt.services.tickets.listTickets({ companyId: COMPANIES.crunch, actor: { userId: "crunch-manager", role: "manager" } });
const offered = (i = 0) => (llm.requests[i].tools ?? []).map((t) => t.name);

describe("T tasks", () => {
  it("shows the named person's tasks even when the reading says 'me'", async () => {
    const text = start();
    await text(MAYA, "add checkup 14 to my tasks", [act({ intent: "create_task", person: "me", task: "checkup 14" })]);
    const out = await text(ALEX, "show me mayas tasks", [act({ intent: "list_tasks", person: "me" })], "tasks");
    expect(out.reply).toContain("Maya has 1 open task");
  });

  it("a due date given in the next text goes on the same task, not a second one", async () => {
    const text = start();
    await text(MAYA, "add checkup 14 to my tasks", [act({ intent: "create_task", person: "me", task: "checkup 14" })]);
    const out = await text(MAYA, "It's due tmrw", [act({ intent: "create_task", person: "me", task: "checkup 14", due: "tmrw" })]);
    expect(out.reply).toMatch(/#1 checkup 14, due Thu Nov 19/);
    expect(await tickets()).toHaveLength(1);
  });

  it("'check again' repeats the look at the task list, under a new task that just arrived", async () => {
    const text = start();
    await text(MAYA, "what tasks do I have", [act({ intent: "list_tasks", person: "me" })]);
    await text(ALEX, "give maya a task called explosion", [act({ intent: "create_task", person: "Maya", task: "explosion" })]);
    const out = await text(MAYA, "Check again", [act({ intent: "check_messages", person: "me", text: "Check again" })]);
    expect(out.reply).toContain("You have 1 open task");
  });

  it("'what does everyone still have to do' is the team's task list", async () => {
    const text = start();
    await text(MAYA, "add checkup 14 to my tasks", [act({ intent: "create_task", person: "me", task: "checkup 14" })]);
    const out = await text(JAMIE, "what does everyone still have to do", [act({ intent: "check_messages", person: "everyone" })]);
    expect(out.reply).toMatch(/The team has 1 open task.*Maya/s);
  });

  it("asking for a document makes a document, not a task", async () => {
    const text = start(["Here it is."]);
    const out = await text(ALEX, "make a one-page doc of our refund policy and send it here",
      [act({ intent: "create_task", person: "me", task: "one-page doc of our refund policy" })], "tasks");
    expect(out.route).toBe("agent");
    expect(await tickets()).toHaveLength(0);
    expect(offered()).not.toContain("create_ticket");
    const real = await text(ALEX, "remind me to make a doc of our refund policy", [act({ intent: "create_task", person: "me", task: "make a doc of our refund policy" })]);
    expect(real.reply).toMatch(/Added #1/);
  });
});

describe("T sentences that are not what they look like", () => {
  it("a sentence about someone is not a task name", async () => {
    const text = start();
    const out = await text(ALEX, "maya wanted to set a task shes not able to do it", [act({ intent: "create_task", person: "Maya", task: "shes not able to do it" })]);
    expect(out.reply).toMatch(/What should I call Maya's task\?/);
    expect(await tickets()).toHaveLength(0);
  });

  it("making a schedule is never filed as a task", async () => {
    const text = start(["Working on it."]);
    const out = await text(ALEX, "make next week's schedule", [act({ intent: "create_task", person: "me", task: "next week's schedule" })], "schedule");
    expect(out.route).toBe("agent");
    expect(await tickets()).toHaveLength(0);
  });

  it("'did alex say anything about …' looks back instead of asking Alex", async () => {
    const text = start(["Not that I know of."]);
    const out = await text(MAYA, "did alex say anything about closing early", [act({ intent: "ask_person", person: "Alex", text: "did alex say anything about closing early" })]);
    expect(out.route).toBe("agent");
    expect((await text(ALEX, "hi")).reply).not.toMatch(/closing early/);
  });

  it("'what did jordan ask me' still works after it was answered", async () => {
    const text = start();
    await text(JORDAN, "can i have monday off", [act({ intent: "ask_person", person: "the manager", text: "can i have monday off" })]);
    await text(ALEX, "hey");
    await text(ALEX, "no", [act({ intent: "answer_request", person: "Jordan", text: "no", answer: "no" })]);
    // Someone else's new question arrives in the same reply without hiding the answer.
    await text(MAYA, "can I leave early", [act({ intent: "ask_person", person: "the manager", text: "can I leave early" })]);
    const out = await text(ALEX, "what did jordan ask me about", [act({ intent: "check_messages", person: "Jordan" })]);
    expect(out.reply).toMatch(/monday off.*You said no.*leave early/s);
  });
});

describe("T people", () => {
  it("'so yes or nov' shows the answer instead of asking the question again", async () => {
    const text = start();
    await text(MAYA, "ask alex if I can take friday off", [act({ intent: "ask_person", person: "Alex", text: "if I can take friday off" })]);
    expect((await text(ALEX, "hey")).reply).toContain('Maya asks: "Can I take friday off?');
    await text(ALEX, "yes", [act({ intent: "answer_request", person: "Maya", text: "yes", answer: "yes" })]);
    await text(MAYA, "thanks");
    for (const intent of ["ask_person", "pass_message"] as const) {
      const out = await text(MAYA, "So yes or Nov", [act({ intent, person: "the manager", text: "So yes or Nov" })]);
      expect(out.reply).toMatch(/Alex said yes/);
    }
  });

  it("asks who a bare answer is for when two people are waiting", async () => {
    const text = start();
    await text(MAYA, "can I leave early today", [act({ intent: "ask_person", person: "the manager", text: "can I leave early today" })]);
    await text(JORDAN, "can i have monday off", [act({ intent: "ask_person", person: "the manager", text: "can i have monday off" })]);
    await text(ALEX, "hey");
    const which = await text(ALEX, "nah we need him that day", [act({ intent: "answer_request", person: "Maya", text: "nah we need him that day", answer: "no" })]);
    expect(which.reply).toMatch(/Which one/);
    await text(ALEX, "jordans", [act({ intent: "answer_request", person: "Jordan", text: "jordans", answer: "no" })]);
    expect((await text(JORDAN, "hey")).reply).toMatch(/said no/);
    expect((await text(MAYA, "hey")).reply).not.toMatch(/said/);
  });

  it("does not hand the agent a way to message people when nobody asked for that", async () => {
    const text = start(["I'm not sure."]);
    await text(MAYA, "whats the wifi password", [act({ intent: "other" })], "company");
    expect(offered()).not.toContain("message_person");
  });
});

it("T never promises to pass something on when nothing was sent", async () => {
  const text = start(["I'll ask Alex about Friday off and pass on the answer."]);
  const out = await text(MAYA, "hmm not sure about friday", [act({ intent: "other" })], "schedule");
  expect(out.reply).toMatch(/haven't passed anything on to Alex/);
});

describe("T reading the schedule", () => {
  const draft = (assignments: [string, string[]][]): ScheduleDraft => ({
    id: 4, companyId: COMPANIES.crunch, status: "draft", weekStart: "2026-11-16", createdAt: "2026-11-15T00:00:00Z",
    result: {
      status: "feasible", feasible: true, message: "ok", weekStart: "2026-11-16", periodEnd: "2026-11-22", draftStatus: "complete",
      assignments: assignments.map(([date, employeeIds], i) => ({
        shiftId: `s${i}`, date, weekday: "thursday", hours: 6, requiredEmployees: 1, start: "15:00", end: "21:00", label: "Afternoon", employeeIds,
        employeeNames: employeeIds.map((id) => ({ "ct-t1": "Maya Patel", "ct-t2": "Jordan Kim" })[id]!),
      })),
      totalHours: 0, requiredHours: 0, hoursByEmployee: [], unfilledShifts: [], stats: { employees: 0, shifts: 0, slots: 0, nodesExplored: 0, searchComplete: true, durationMs: 0 },
    } as unknown as ScheduleDraft["result"],
  });

  it("answers from the saved draft, for the person and day asked about", async () => {
    const text = start();
    vi.spyOn(rt.services.scheduling, "getDraft").mockResolvedValue(draft([["2026-11-19", ["ct-t1", "ct-t2"]], ["2026-11-20", ["ct-t2"]]]));
    expect((await text(MAYA, "am i working friday", other, "schedule")).reply).toMatch(/not on the schedule.*Fri Nov 20/i);
    const thursday = (await text(MAYA, "who am i working with tomorrow", other, "schedule")).reply!;
    expect(thursday).toMatch(/Thu Nov 19.*with Jordan/s);
    expect(thursday).toMatch(/draft/i);
    // The model sometimes reads this as a question for the manager.
    const asked = await text(MAYA, "am i working friday", [act({ intent: "ask_person", person: "the manager", text: "am i working friday" })]);
    expect(asked.reply).toMatch(/not on the schedule/);
    for (const intent of ["availability", "check_messages"] as const) {
      const again = await text(MAYA, "when do i work this week", [act({ intent, text: "when do i work this week" })], "chat");
      expect(again.reply).toMatch(/Thu Nov 19/);
      expect(rt.staffTexts.list(COMPANIES.crunch)).toHaveLength(0);
    }
    expect((await text(ALEX, "is maya on thursday", [act({ intent: "check_messages", person: "Maya" })])).reply).toMatch(/Maya is on:.*Thu Nov 19/s);
    const all = (await text(ALEX, "whos working friday", other, "schedule")).reply!;
    expect(all).toContain("Jordan");
    expect(all).not.toContain("Maya");
    expect((await text(MAYA, "am i working december 9", other, "schedule")).reply).toMatch(/only covers/i);
  });

  it("'who else is on the team' is not a schedule question", async () => {
    const text = start(["Ten people."]);
    expect((await text(MAYA, "who else is on the team", other, "schedule")).route).toBe("agent");
  });

  it("reads a draft that still has gaps, and says so", async () => {
    const text = start();
    const partial = draft([["2026-11-19", ["ct-t1"]]]);
    Object.assign(partial.result, { status: "infeasible", feasible: false, draftStatus: "incomplete" });
    vi.spyOn(rt.services.scheduling, "getDraft").mockResolvedValue(partial);
    expect((await text(MAYA, "what days am i on", other)).reply).toMatch(/Thu Nov 19.*still has gaps/s);
  });

  it("says so when there is no schedule yet", async () => {
    const text = start();
    vi.spyOn(rt.services.scheduling, "getDraft").mockResolvedValue(null);
    expect((await text(MAYA, "am i working friday", other, "schedule")).reply).toMatch(/no schedule/i);
  });
});

it("T the agent knows who is on the team and what they can teach", async () => {
  const text = start(["Jordan can."]);
  await text(ALEX, "tell me how the tutoring team divides its work", [act({ intent: "other" })], "company");
  expect(String(llm.requests[0].messages[0].content)).toMatch(/Jordan Kim.*Science/);
});

describe("T second live run, unseen phrasing", () => {
  const ask = (t: string) => [act({ intent: "ask_person", person: "the manager", text: t })];

  it("'i gotta miss thursday' is a day off to approve, and 'thursdays fine' answers that one", async () => {
    const text = start();
    const q = "i gotta miss thursday, my kid has a recital. is that cool w alex?";
    expect((await text(MAYA, q, ask(q))).reply).toMatch(/not approved until/i);
    const swap = "hey can you see if alex is ok with me switching to mornings";
    expect((await text(JORDAN, swap, ask("can you see if alex is ok with me switching to mornings"))).reply).toContain('"Is alex ok with me switching to mornings?"');
    await text(ALEX, "good morning");
    const out = await text(ALEX, "thursdays fine", [act({ intent: "answer_request", person: "Jordan", text: "thursdays fine", answer: "yes" })]);
    expect(out.reply).toMatch(/tell Maya yes.*Thu Nov 19 is marked off/s);
  });

  it("a lead or manager can tell everyone; staff cannot", async () => {
    const text = start();
    const everyone = [act({ intent: "pass_message", person: "everyone", text: "we close early on friday" })];
    const out = await text(ALEX, "let everyone know we close early on friday", everyone);
    expect(out.reply).toMatch(/everyone/i);
    expect((await text(MAYA, "hi")).reply).toContain('Alex says: "we close early on friday"');
    expect((await text(JORDAN, "hi")).reply).toContain("we close early on friday");
    expect((await text(ALEX, "hi")).reply).not.toContain("says");
    expect((await text(MAYA, "tell everyone im the best", [act({ intent: "pass_message", person: "everyone", text: "im the best" })])).reply).toMatch(/lead or manager/);
    expect((await text(JORDAN, "hi")).reply).not.toContain("the best");
  });

  it("a lead hears when the task they gave is finished", async () => {
    const text = start();
    await text(JAMIE, "put restock paper on jordans list", [act({ intent: "create_task", person: "Jordan", task: "restock paper" })]);
    await text(JORDAN, "paper is restocked", [act({ intent: "change_task", change: "done", task: "restock paper" })]);
    expect((await text(JAMIE, "hi")).reply).toContain("Jordan finished #1 restock paper");
  });

  it("a rename keeps only the new name", async () => {
    const text = start();
    await text(MAYA, "remind me to email the lopez family", [act({ intent: "create_task", person: "me", task: "email the lopez family" })]);
    for (const t of ["call it email lopez parents instead", "rename it to email lopez parents"]) {
      expect((await text(MAYA, t, [act({ intent: "change_task", change: "rename", text: t })])).reply).toBe("Renamed it: #1 email lopez parents.");
    }
    const about = await text(MAYA, "what do i have to do this week", other);
    expect(about.reply).toMatch(/You have/);
  });

  it("a reported problem always becomes one ticket for the manager", async () => {
    const text = start();
    const out = await text(MAYA, "the printer is jammed again", other);
    expect(out.reply).toMatch(/#1 printer is jammed again.*Alex/i);
    expect((await tickets())[0].assigneeEmployeeId).toBe("ct-owner");
    await text(JORDAN, "the printer is jammed again", other);
    expect(await tickets()).toHaveLength(1);
  });

  it("'what was the thing about lopez' is not answered with an unrelated open question", async () => {
    const text = start(["You have a task about them."]);
    await text(MAYA, "can I have friday off", ask("can I have friday off"));
    expect((await text(MAYA, "what was the thing about lopez", [act({ intent: "check_messages" })])).route).toBe("agent");
  });
});

describe("T third live run", () => {
  const P = "+13105550405", LUCAS = "+13105550406";
  it("books the day for 'would it be possible to get friday off', but not for a range", async () => {
    const text = start();
    const q = "would it be possible to get friday off, doctors appointment";
    expect((await text(P, q, [act({ intent: "ask_person", person: "the manager", text: q })])).reply).toMatch(/Fri Nov 20.*not approved until/s);
    const range = "can I get monday to wednesday off";
    expect((await text(P, range, [act({ intent: "ask_person", person: "the manager", text: range })])).reply).not.toMatch(/not approved until/);
  });

  it("never marks a task done when asked to delete it", async () => {
    const text = start();
    await text(ALEX, "add grade tests", [act({ intent: "create_task", person: "me", task: "grade tests" })]);
    const out = await text(ALEX, "delete the grade tests task", [act({ intent: "change_task", change: "done", task: "grade tests" })]);
    expect(out.reply).toMatch(/can't delete/i);
    expect((await tickets())[0].status).toBe("open");
  });

  it("'move priyas grading to lucas' gives it to Lucas", async () => {
    const text = start();
    await text(ALEX, "give priya grade tests", [act({ intent: "create_task", person: "Priya", task: "grade tests" })]);
    const out = await text(ALEX, "move priyas grade tests to lucas", [act({ intent: "change_task", change: "assign", person: "Priya", task: "grade tests" })]);
    expect(out.reply).toMatch(/now Lucas's/);
  });

  it("'the whole team' is everyone, whoever the reading picked", async () => {
    const text = start();
    const t = "let the whole team know the wifi is down till 5";
    await text(JAMIE, t, [act({ intent: "pass_message", person: "Alex", text: "team know the wifi is down till 5" })]);
    for (const who of [ALEX, LUCAS]) expect((await text(who, "hi")).reply).toContain('Jamie says: "the wifi is down till 5"');
    expect((await text(P, "tell the whole team im sick of this", other)).reply).toMatch(/lead or manager/);
  });

  it("'what's priya working on' is about tasks", async () => {
    const text = start();
    expect((await text(ALEX, "what's priya working on", [act({ intent: "check_messages", person: "Priya" })])).reply).toMatch(/Priya has no open tasks/);
    expect((await text(JAMIE, "what is everybody working on", other, "schedule")).reply).toMatch(/The team has no open tasks/);
    expect((await text(JAMIE, "what is everybody working on", [act({ intent: "list_tasks", person: "Jamie Fox" })], "tasks")).reply).toMatch(/The team has no open tasks/);
  });

  it("asks a coworker to do something in plain words", async () => {
    const text = start();
    await text(MAYA, "could u ask jordan to bring the calculators tmrw", [act({ intent: "ask_person", person: "Jordan", text: "could u ask jordan to bring the calculators tmrw" })]);
    expect((await text(JORDAN, "hi")).reply).toContain('Maya asks: "Can you bring the calculators tmrw?"');
  });

  it("emailing someone outside the team is not a text to a teammate", async () => {
    const text = start(["Here is a draft."]);
    expect((await text(ALEX, "can you email the lopez family that we're closed friday", [act({ intent: "pass_message", person: "me", text: "we're closed friday" })])).route).toBe("agent");
  });

  it("keeps an availability text the rules can't fully read, for the manager to review", async () => {
    const text = start();
    const out = await text(MAYA, "im free on saturdays now", [act({ intent: "availability", text: "im free on saturdays now" })]);
    expect(out.reply).toMatch(/passed this to your manager|Noted/);
    expect(rt.staffTexts.list(COMPANIES.crunch)).toHaveLength(1);
  });

  it("never shows a person an instruction that was written for the model", async () => {
    const llm2 = new MockLLMClient([callTools(["generate_schedule", { unavailability: [{ employee: "Maya Patel", weekday: "thursday" }] }]), say("Done.")]);
    rt = testRuntime(llm2, { config: { scheduleIntake: { useModel: false } } as never });
    const out = await rt.imessage.handle({ conversationId: "dm-a", messageId: "x1", sender: ALEX, text: "schedule next week pls", chatType: "dm" });
    expect(out.reply).not.toMatch(/as the user provided|Ask the user|the tool/i);
  });
});

it("T questions about what we do stay off the web", () => {
  for (const text of ["do we offer online sessions", "what grade levels do we teach", "how much do we charge online"]) {
    for (const recentTools of [[], ["research"]]) expect(offerResearch({ text, recentTools })).toBe(false);
  }
  expect(offerResearch({ text: "what do other tutoring centers near us charge", recentTools: [] })).toBe(true);
});

describe("T approving something by text", () => {
  const pending = (count: number) => {
    vi.spyOn(rt.registry, "pendingApprovals").mockReturnValue(count);
    return vi.spyOn(rt.registry, "resolveApproval").mockResolvedValue({ pending: count, claimed: count === 1 });
  };
  const askOff = [act({ intent: "ask_person", person: "the manager", text: "can I have friday off" })];

  it("APPROVE and CANCEL work in a manager's own chat, and only there", async () => {
    const text = start(["Hm?", "Hm?"]);
    const resolve = pending(1);
    expect((await text(ALEX, "CANCEL")).reply).toMatch(/canceled/i);
    expect(resolve).toHaveBeenCalledTimes(1);
    await text(MAYA, "APPROVE");
    await rt.imessage.handle({ conversationId: "grp", messageId: "g1", sender: ALEX, text: "along approve", chatType: "group" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("'approve' answers a waiting question when no action is pending, and asks when both are", async () => {
    const text = start();
    await text(MAYA, "can I have friday off", askOff);
    await text(ALEX, "hey");
    const resolve = pending(1);
    expect((await text(ALEX, "approve")).reply).toMatch(/which/i);
    expect(resolve).not.toHaveBeenCalled();
    pending(0);
    expect((await text(ALEX, "approve", [act({ intent: "answer_request", person: "Maya", text: "approve", answer: "yes" })])).reply).toMatch(/tell Maya yes/);
  });
});

describe("T owner's Photon test, 2026-12-27", () => {
  const friday = [act({ intent: "ask_person", person: "the manager", text: "if I can take Friday off" })];

  it("answers the person first, then passes on what was waiting", async () => {
    const text = start(["Hey! Not much, you?"]);
    await text(MAYA, "Can u ask the manager if I can take Friday off", friday);
    const out = (await text(ALEX, "hey ehats up", other)).reply!;
    expect(out).toMatch(/^Hey! Not much, you\?\n\nMaya asks: "Can I take Friday off\?/);
    await text(MAYA, "tell alex hi", [act({ intent: "pass_message", person: "Alex", text: "hi" })]);
    expect((await text(ALEX, "hey")).reply).toBe('Hey Alex!\n\nMaya says: "hi"');
  });

  it("says an answer once, however 'So?' was read", async () => {
    for (const intent of ["ask_person", "pass_message", "check_messages", "other"] as const) {
      const text = start(['Alex said yes to "Can I take Friday off?" (Fri Nov 20). Their words: "yea you can take it off"']);
      await text(MAYA, "Can u ask the manager if I can take Friday off", friday);
      await text(ALEX, "hey");
      await text(ALEX, "tell maya yea you can take it off", [act({ intent: "answer_request", person: "Maya", text: "yea you can take it off", answer: "yes" })]);
      const out = (await text(MAYA, "So?", [act({ intent, person: "the manager", text: "So?" })])).reply!;
      expect(out.match(/Alex said yes/g)).toHaveLength(1);
      rt.db.close();
    }
    start();
  });

  it("'did she do it' brings the finished task, not an old question", async () => {
    const text = start();
    await text(MAYA, "Can u ask the manager if I can take Friday off", friday);
    await text(ALEX, "hey");
    await text(ALEX, "yes", [act({ intent: "answer_request", person: "Maya", text: "yes", answer: "yes" })]);
    await text(ALEX, "give maya checkup 5", [act({ intent: "create_task", person: "Maya", task: "checkup 5" })]);
    await text(MAYA, "finished checkup 5", [act({ intent: "change_task", change: "done", task: "checkup 5" })]);
    expect((await text(ALEX, "did she do it", [act({ intent: "check_messages", person: "Maya" })])).reply).toBe("Maya finished #1 checkup 5.");
  });
});

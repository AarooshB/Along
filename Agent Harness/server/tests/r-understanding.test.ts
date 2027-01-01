/**
 * R: understanding first. Replays the live texts of 2026-12-19 and 2026-12-27 that went wrong when the
 * channel guessed from trigger words. The interpreter is scripted here (what the model reads); everything
 * after it — grounding, permissions, delivery, wording — is code and is what these tests pin down.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ImessageOutcome } from "../src/channels/imessageGateway";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import type { Act, InterpretInput, Understanding } from "../src/understanding/types";
import { COMPANIES, testRuntime, type TestRuntime } from "./helpers";

const ALEX = "+13105550401"; // owner
const JAMIE = "+13105550402"; // administrative coordinator → lead
const MAYA = "+13105550403"; // tutor
const JORDAN = "+13105550404"; // tutor

const act = (a: Partial<Act> & Pick<Act, "intent">): Act => ({ person: "", text: "", answer: "none", task: "", change: "none", due: "", ...a });
let rt: TestRuntime;
let seen: InterpretInput[] = [];
let n = 0;
function start(replies: string[] = [], relay: "pending" | "instant" = "pending") {
  const queue: (Understanding | null)[] = [];
  seen = [];
  rt = testRuntime(new MockLLMClient(replies.map((r) => say(r))), {
    config: { scheduleIntake: { useModel: false }, imessage: { contacts: "", contactsOnly: false, apiKey: undefined, wakeWord: "along", relay } },
    interpreter: { interpret: async (input) => { seen.push(input); return queue.shift() ?? null; } },
  });
  return async (sender: string, text: string, acts?: Act[], extra: { topic?: Understanding["topic"]; messageId?: string } = {}): Promise<ImessageOutcome> => {
    queue.length = 0;
    if (acts) queue.push({ acts, topic: extra.topic ?? "chat" });
    return rt.imessage.handle({ conversationId: `dm-${sender}`, messageId: extra.messageId ?? `r${++n}`, sender, text, chatType: "dm" });
  };
}
const tickets = () => rt.services.tickets.listTickets({ companyId: COMPANIES.crunch, actor: { userId: "crunch-manager", role: "manager" } });
const staffTexts = () => rt.staffTexts.list(COMPANIES.crunch);
const daysOff = () => (rt.local!.directory.roster(COMPANIES.crunch)!.employees).flatMap((e) => (e.approvedTimeOff ?? []).map((d) => `${e.id} ${d.date}`));
afterEach(() => rt?.db.close());

const askFriday = act({ intent: "ask_person", person: "the manager", text: "Can I take Friday off?" });

describe("R questions and answers between people", () => {
  it("answers an inbox check from the waiting questions, including one being delivered right now", async () => {
    const text = start(["No questions right now."]);
    await text(MAYA, "Ask the manager if I can take Friday off", [askFriday]);
    const first = await text(ALEX, "any questions for me?");
    expect(first.reply).toMatch(/^Maya asks:.*Friday off/i);
    expect(first.reply?.match(/Friday off/gi)).toHaveLength(1);
    expect((await text(ALEX, "Do I have any questions for me?")).reply).toMatch(/Maya.*Friday off/i);
    await text(ALEX, "yes");
    expect((await text(ALEX, "any questions for me?")).reply).toMatch(/no .*questions/i);
    expect((rt.llm as MockLLMClient).callCount).toBe(0);
  });

  it("asks the manager, brings back the actual answer, and only then books the day off", async () => {
    const text = start();
    const asked = await text(MAYA, "Ask the manager if I can take Friday off", [askFriday]);
    expect(asked.route).toBe("understood");
    expect(asked.reply).toMatch(/Alex/);
    expect(asked.reply).not.toMatch(/unavailable|noted for the next schedule/i);
    expect([...staffTexts(), ...daysOff()]).toEqual([]); // asking is not the same as being off

    const seenByAlex = await text(ALEX, "hi does maya have a question", [act({ intent: "check_messages", person: "Maya" })]);
    expect(seenByAlex.reply).toContain("Can I take Friday off?");
    expect(seenByAlex.reply).not.toMatch(/don't have information/i);

    const answered = await text(ALEX, "tell maya yess", [act({ intent: "pass_message", person: "Maya", text: "yess", answer: "yes" })]);
    expect(answered.reply).toMatch(/Maya/);
    expect(answered.reply).toMatch(/Nov 20/); // the Friday she asked about
    expect(daysOff()).toEqual(["ct-t1 2026-11-20"]); // a hard rule for every later schedule

    const told = await text(MAYA, "Thanks");
    expect(told.reply).toMatch(/Alex said yes/i);
    expect(told.reply).toMatch(/Friday off/i);

    const again = await text(MAYA, "So yes or no", [act({ intent: "check_messages", person: "Alex" })]);
    expect(again.reply).toMatch(/said yes/i);
  });

  it("a no is delivered as a no and books nothing", async () => {
    const text = start();
    await text(MAYA, "Ask the manager if I can take Friday off", [askFriday]);
    await text(ALEX, "hi");
    await text(ALEX, "no sorry we're short that day", [act({ intent: "answer_request", person: "Maya", text: "no sorry we're short that day", answer: "no" })]);
    const told = await text(MAYA, "hey");
    expect(told.reply).toMatch(/Alex said no/i);
    expect(told.reply).toContain("short that day");
    expect(daysOff()).toEqual([]);
  });

  it("never reads a reversed answer: the words decide, not the model's label", async () => {
    const text = start();
    await text(MAYA, "Ask the manager if I can take Friday off", [askFriday]);
    await text(ALEX, "hi");
    await text(ALEX, "tell maya no", [act({ intent: "answer_request", person: "Maya", text: "no", answer: "yes" })]);
    expect((await text(MAYA, "hi")).reply).toMatch(/said no/i);
    expect(daysOff()).toEqual([]);
  });

  it("does not approve a question the manager has not seen yet", async () => {
    const text = start();
    await text(MAYA, "Ask the manager if I can take Friday off", [askFriday]);
    const out = await text(ALEX, "tell maya yes", [act({ intent: "pass_message", person: "Maya", text: "yes", answer: "yes" })]);
    expect(out.reply).toContain("Can I take Friday off?");
    expect(daysOff()).toEqual([]);
  });

  it("a coworker's yes is only an answer: it cannot approve time off", async () => {
    const text = start();
    await text(MAYA, "ask jordan if I can take friday off", [act({ intent: "ask_person", person: "Jordan", text: "can I take friday off" })]);
    await text(JORDAN, "hi");
    await text(JORDAN, "yes", [act({ intent: "answer_request", person: "Maya", text: "yes", answer: "yes" })]);
    expect((await text(MAYA, "hi")).reply).toMatch(/Jordan said yes/i);
    expect(daysOff()).toEqual([]);
  });

  it("passes the sender's own words on, not the model's rewrite", async () => {
    const text = start();
    await text(ALEX, "tell maya don't come in at 5", [act({ intent: "pass_message", person: "Maya", text: "Please come in at 5" })]);
    const got = await text(MAYA, "hi");
    expect(got.reply).toContain("don't come in at 5");
    expect(got.reply).not.toContain("Please come in");
    expect(got.reply).toMatch(/Alex/);
  });

  it("asks which one when two questions are open, and says so when a name is unknown", async () => {
    const text = start();
    await text(MAYA, "ask the manager if I can take friday off", [askFriday]);
    await text(JORDAN, "ask the manager if I can leave early", [act({ intent: "ask_person", person: "manager", text: "can I leave early" })]);
    await text(ALEX, "hi");
    const which = await text(ALEX, "yes", [act({ intent: "answer_request", text: "yes", answer: "yes" })]);
    expect(which.reply).toMatch(/Maya/);
    expect(which.reply).toMatch(/Jordan/);
    expect(daysOff()).toEqual([]);
    expect((await text(ALEX, "tell zoe hi", [act({ intent: "pass_message", person: "Zoe", text: "hi" })])).reply).toMatch(/Zoe/);
  });

  it("tells the sender honestly when the message goes out", async () => {
    const pending = await start()(MAYA, "tell alex I'm running late", [act({ intent: "pass_message", person: "Alex", text: "I'm running late" })]);
    expect(pending.reply).toMatch(/next time (they|Alex) texts?/i);
    expect(pending.outbound ?? []).toEqual([]);
    rt.db.close();
    const sent = await start([], "instant")(MAYA, "tell alex I'm running late", [act({ intent: "pass_message", person: "Alex", text: "I'm running late" })]);
    expect(sent.outbound).toEqual([{ toPhone: ALEX, text: expect.stringContaining("I'm running late") }]);
  });
});

describe("R tasks", () => {
  it("creates the task from a follow-up that fills in the details", async () => {
    const text = start();
    const ask = await text(MAYA, "Can you add something to tasks for me", [act({ intent: "create_task", person: "me" })]);
    expect(ask.reply).toMatch(/\?$/);
    expect(await tickets()).toHaveLength(0);
    const out = await text(MAYA, "It's called checkup 14 it's for me due tmrw", [act({ intent: "create_task", person: "me", task: "checkup 14", due: "tmrw" })]);
    expect(await tickets()).toEqual([expect.objectContaining({ title: "checkup 14", assigneeEmployeeId: "ct-t1", dueDate: "2026-11-19" })]);
    expect(out.reply).toMatch(/checkup 14/);
    expect(out.reply).toMatch(/Nov 19/);
    expect(staffTexts()).toHaveLength(0);
  });

  it("asks for a name instead of inventing one", async () => {
    const text = start();
    const out = await text(ALEX, "maya wanted to set a task shes not able to do it", [act({ intent: "create_task", person: "Maya", task: "Weekly planning session" })]);
    expect(out.reply).toMatch(/\?$/);
    expect(await tickets()).toHaveLength(0);
    await text(ALEX, "checkup 3", [act({ intent: "create_task", person: "Maya", task: "checkup 3" })]);
    expect(await tickets()).toEqual([expect.objectContaining({ title: "checkup 3", assignee: "Maya Patel" })]);
  });

  it("shows and completes active tasks behind a full page of completed tasks", async () => {
    const text = start();
    const manager = { companyId: COMPANIES.crunch, actor: { userId: "crunch-manager", role: "manager" as const } };
    const create = (title: string, status: "open" | "in_progress" | "done") =>
      rt.services.tickets.createTicket(manager, { title, status, assignee: "Maya Patel", assigneeEmployeeId: "ct-t1" });
    const { ticket } = await create("prepare packets", "open");
    await create("grade papers", "in_progress");
    for (let i = 0; i < 100; i++) await create("finished " + i, "done");
    const list = await text(MAYA, "What tasks do I have?", [act({ intent: "list_tasks", person: "me" })]);
    expect(list.reply).toMatch(/2 open tasks.*prepare packets.*grade papers/s);
    expect(seen[0].tasks.map(t => t.title)).toEqual(["grade papers", "prepare packets"]);
    await text(MAYA, `mark #${ticket.id} done`, [act({ intent: "change_task", change: "done" })]);
    expect((await rt.services.tickets.getTicket(manager, ticket.id))?.status).toBe("done");
  });

  it("lists from the task list every time, so a new task shows up at once", async () => {
    const text = start();
    const mine = act({ intent: "list_tasks", person: "me" });
    expect((await text(MAYA, "What tasks do I have", [mine])).reply).toMatch(/no open tasks/i);
    await text(ALEX, "add a task for maya called explode", [act({ intent: "create_task", person: "Maya", task: "explode" })]);
    await text(ALEX, "and one named explosion due next friday", [act({ intent: "create_task", person: "Maya", task: "explosion", due: "next friday" })]);
    const list = (await text(MAYA, "What tasks do I have", [mine])).reply!;
    expect(list).toMatch(/2 open tasks/);
    expect(list).toContain("explode");
    expect(list).toContain("explosion");
  });

  it("renames, finishes and re-dates the task the person means", async () => {
    const text = start();
    await text(ALEX, "add a task for maya called checkup", [act({ intent: "create_task", person: "Maya", task: "checkup" })]);
    await text(ALEX, "call it checkup 3 instead", [act({ intent: "change_task", change: "rename", text: "checkup 3" })]);
    await text(ALEX, "make it due friday", [act({ intent: "change_task", change: "due", due: "friday" })]);
    expect(await tickets()).toEqual([expect.objectContaining({ title: "checkup 3", dueDate: "2026-11-20" })]);
    await text(MAYA, "I finished checkup 3", [act({ intent: "change_task", change: "done", task: "checkup 3" })]);
    expect((await tickets())[0].status).toBe("done");
  });
});

describe("R who can do what", () => {
  it("staff see and hand out only their own tasks; a lead can do both for the team", async () => {
    const text = start();
    await text(ALEX, "task for jordan: grade essays", [act({ intent: "create_task", person: "Jordan", task: "grade essays" })]);
    const nosy = await text(MAYA, "show me jordan's tasks", [act({ intent: "list_tasks", person: "Jordan" })]);
    expect(nosy.reply).not.toContain("grade essays");
    const bossy = await text(MAYA, "give jordan a task to print worksheets", [act({ intent: "create_task", person: "Jordan", task: "print worksheets" })]);
    expect(bossy.reply).toMatch(/lead|manager/i);
    expect(await tickets()).toHaveLength(1);
    expect((await text(JAMIE, "show me jordan's tasks", [act({ intent: "list_tasks", person: "Jordan" })])).reply).toContain("grade essays");
    await text(JAMIE, "give jordan a task to print worksheets", [act({ intent: "create_task", person: "Jordan", task: "print worksheets" })]);
    expect(await tickets()).toHaveLength(2);
  });

  it("the same limits hold when the agent calls the tools itself", async () => {
    start();
    const maya = (await rt.services.identities.resolvePhone!(MAYA))!;
    const jamie = (await rt.services.identities.resolvePhone!(JAMIE))!;
    const alex = (await rt.services.identities.resolvePhone!(ALEX))!;
    expect([maya.level, jamie.level, alex.level]).toEqual(["staff", "lead", "owner"]);
    const run = (actor: typeof maya, name: string, args: unknown) =>
      rt.registry.execute(name, args, { sessionId: "imessage:x", now: rt.clock(), actor, source: "direct" });
    expect(await run(alex, "create_ticket", { title: "grade essays", assignee: "Jordan" })).toMatchObject({ ok: true });
    expect(await run(maya, "create_ticket", { title: "print worksheets", assignee: "Jordan" })).toMatchObject({ ok: false, errorType: "permission_denied" });
    expect(await run(maya, "list_tickets", {})).toMatchObject({ ok: true, output: { count: 0 } });
    expect(await run(jamie, "list_tickets", {})).toMatchObject({ ok: true, output: { count: 1 } });
    expect(await run(jamie, "update_ticket", { ticketId: 1, dueDate: "2026-11-20" })).toMatchObject({ ok: true });
    // A lead still cannot change the company or build schedules.
    expect(await run(jamie, "update_company_profile", { description: "x" })).toMatchObject({ ok: false, errorType: "permission_denied" });
  });
});

describe("R routing", () => {
  it("answers exact business questions from the profile even when both models are unavailable", async () => {
    const text = start();
    const result = await text(MAYA, "What time do we open on Saturday?");
    expect(result.reply).toMatch(/Sat.*9am/);
    expect((await text(MAYA, "What is our company called?")).reply).toContain("Crunch Tutor");
    expect((await text(MAYA, "What time do we open on Weds?")).reply).toMatch(/Wed.*3pm/);
    expect((await text(MAYA, "When do we close Thur?")).reply).toMatch(/Thu.*9pm/);
    expect((await text(ALEX, "What's our pricing?")).reply).toContain("$50");
    expect((await text(MAYA, "What's our cancellation policy?")).reply).toMatch(/cancel/i);
    expect(seen).toHaveLength(0);
    expect((rt.llm as MockLLMClient).callCount).toBe(0);
    expect(rt.harness.sessions.get({ companyId: COMPANIES.crunch, userId: "crunch-employee",
      sessionId: "imessage:dm-" + MAYA })[1]?.content).toBe(result.reply);
  });

  it("keeps combined questions, unknown facts and new manager notices in context", async () => {
    const text = start(["Both questions", "Unknown policy", "Check with Alex", "Alex says we're closed."]);
    expect((await text(MAYA, "What are our hours and what’s on my list?")).reply).toBe("Both questions");
    expect((await text(ALEX, "What's our free pizza policy?")).reply).toBe("Unknown policy");
    await text(ALEX, "tell Maya we are closed tomorrow", [act({ intent: "pass_message", person: "Maya", text: "we are closed tomorrow" })]);
    const out = await text(MAYA, "Are we open tomorrow?");
    expect(out.reply).toMatch(/Check with Alex.*closed tomorrow/is);
    expect((await text(MAYA, "What time do we open tomorrow?")).reply).toMatch(/Alex.*closed/i);
  });

  it("availability is still saved for the schedule, next to anything else in the text", async () => {
    const text = start();
    const out = await text(MAYA, "I can't work saturday, and add a task for me to fix the printer", [
      act({ intent: "availability", person: "me", text: "I can't work saturday" }),
      act({ intent: "create_task", person: "me", task: "fix the printer" }),
    ]);
    expect(staffTexts()).toHaveLength(1);
    expect(await tickets()).toHaveLength(1);
    expect(out.reply).toMatch(/Saturday/);
    expect(out.reply).toMatch(/fix the printer/);
  });

  it("anything else goes to the agent, which remembers what code already answered", async () => {
    const text = start(["We're open 3pm to 9pm."]);
    await text(MAYA, "What tasks do I have", [act({ intent: "list_tasks", person: "me" })]);
    const out = await text(MAYA, "and what are our hours", [act({ intent: "other" })], { topic: "company" });
    expect(out.route).toBe("agent");
    expect(out.reply).toBe("We're open 3pm to 9pm.");
    const request = (rt.llm as MockLLMClient).requests[0];
    expect(JSON.stringify(request.messages)).toContain("What tasks do I have");
    expect(request.tools!.map((t) => t.name)).not.toContain("generate_schedule");
  });

  it("falls back to the agent when the reading fails, and shows no error text on the phone", async () => {
    const text = start(["Hello!"]);
    expect((await text(ALEX, "how's it going today", undefined)).reply).toBe("Hello!");
    const broken = await text(ALEX, "tell me something", undefined); // script exhausted → the model is down
    expect(broken.reply).not.toMatch(/script|exhausted|Ollama|could not finish/i);
  });

  it("a redelivered text is answered once, with the same reply", async () => {
    const text = start();
    const acts = [act({ intent: "create_task", person: "me", task: "call parents" })];
    const first = await text(MAYA, "add a task to call parents", acts, { messageId: "dup" });
    const second = await text(MAYA, "add a task to call parents", acts, { messageId: "dup" });
    expect(second.reply).toBe(first.reply);
    expect(await tickets()).toHaveLength(1);
  });

  it("gives the interpreter only what this person may see", async () => {
    const text = start();
    await text(MAYA, "ask the manager if I can take friday off", [askFriday]);
    await text(JORDAN, "what's up with friday", [act({ intent: "check_messages" })]);
    expect(JSON.stringify(seen.at(-1))).not.toMatch(/take friday off/i);
  });
});

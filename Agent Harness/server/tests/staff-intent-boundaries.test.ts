import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config";
import { MockLLMClient, callTools, say, type ScriptStep } from "../src/llm/mockLlmClient";
import type { Act, Topic } from "../src/understanding/types";
import { COMPANIES, FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

const alex = "+13105550401", maya = "+13105550403", jordan = "+13105550404", priya = "+13105550405";
const company = COMPANIES.crunch;
const act = (intent: Act["intent"], fields: Partial<Act> = {}): Act =>
  ({ intent, task: "", due: "", text: "", person: "", change: "none", answer: "none", ...fields });
const pass = (person: string, text = "bring milk") => act("pass_message", { person, text });
const ask = (person: string, text: string) => act("ask_person", { person, text });
const yes = (person: string) => act("answer_request", { person, answer: "yes", text: "yes" });

let rt: TestRuntime;
afterEach(() => rt?.db.close());
function setup(policy = {}, steps: ScriptStep[] = []) {
  let seq = 0, current: Act[] = [], topic: Topic = "chat", now = FIXED_NOW;
  const llm = new MockLLMClient([...steps, ...Array.from({ length: 6 }, () => say("Please clarify."))]);
  rt = testRuntime(llm, {
    clock: () => now, interpreter: { interpret: async () => ({ acts: current, topic }) },
    config: { business: { ...config.business, companyPolicies: JSON.stringify({ [company]: policy }) } },
  });
  const send = async (sender: string, text: string, acts: Act[] = [act("other")], label: Topic = "chat") => {
    current = acts; topic = label;
    return rt.imessage.handle({ conversationId: "dm-" + sender, messageId: "test-" + ++seq, sender, text });
  };
  const later = (days: number) => { now = new Date(now.getTime() + days * 86_400_000); };
  const create = (person = "Maya") => send(alex, "give " + person + " a task to check the projector",
    [act("create_task", { task: "check the projector", person })], "tasks");
  const pending = () => rt.db.prepare("SELECT to_employee_id AS id, text FROM pending_relays WHERE company_id = ? AND delivered_at IS NULL ORDER BY pending_relays.id")
    .all(company) as { id: string; text: string }[];
  const tasks = () => rt.db.prepare("SELECT assignee_employee_id AS assignee,status FROM tickets WHERE company_id = ? ORDER BY id").all(company);
  const decisions = () => rt.db.prepare("SELECT from_employee_id AS who, decision FROM person_requests WHERE company_id = ? ORDER BY id").all(company);
  const leave = () => send(maya, "can I take Friday off?", [ask("the manager", "can I take Friday off?")]);
  return { send, later, llm, create, pending, tasks, decisions, leave };
}

describe("Only act on a teammate's actual request, even after an inaccurate model reading", () => {
  it("pages a reply-only inbox without acknowledging the next page or exposing it in a group", async () => {
    const { send, pending, llm } = setup();
    for (let i = 1; i <= 8; i++) {
      await send(alex, "tell Maya bring box " + i, [pass("Maya", "bring box " + i)]);
    }
    expect(pending()).toHaveLength(8);
    const group = await rt.imessage.handle({ conversationId: "staff-room", chatType: "group", messageId: "next", sender: maya,
      text: "next messages" });
    expect(group.reply).toBeNull();
    const page = await send(maya, "hi");
    expect(page.reply).toMatch(/box 1[\s\S]+box 5[\s\S]+next messages/);
    expect(page.reply).not.toContain("box 6");
    expect(pending()).toHaveLength(3);
    const rest = await send(maya, "next messages");
    expect(rest.reply).toMatch(/box 6[\s\S]+box 8/);
    expect(rest.reply).not.toContain("box 5");
    expect(pending()).toEqual([]);
    expect((await send(maya, "next messages")).reply).toMatch(/No more/);
    expect(llm.callCount).toBe(0);
  });

  it.each(["deniedTools", "requireApproval"])("enforces %s on deterministic sends, leave, task notices and timed sends", async (key) => {
    const { send, pending, create, tasks, decisions, leave } = setup({ [key]: ["message_person"] });
    expect((await send(alex, "tell Maya bring milk", [pass("Maya")])).reply).toMatch(/permission/i);
    expect((await send(alex, "tell everyone bring milk", [pass("everyone")])).reply).toMatch(/permission/i);
    expect((await send(alex, "remind Maya at 4pm to bring milk")).reply).toMatch(/permission/i);
    expect((await leave()).reply).toMatch(/permission/i);
    await create();
    expect(pending()).toEqual([]);
    expect(decisions()).toEqual([]);
    expect(tasks()).toHaveLength(1);
    expect(rt.db.prepare("SELECT id FROM outbox").all()).toEqual([]);
  });

  it("a partial second request cannot drop a negation or authorize writes", async () => {
    const { send, pending, tasks, llm } = setup({}, [
      callTools(["message_person", { to: "Maya", message: "the code is 321" }], ["create_ticket", { title: "the code is 321", assignee: "Maya" }]),
    ]);
    await send(alex, "Show my tasks but do not tell Maya the code is 321", [
      act("list_tasks", { person: "me" }), act("other", { text: "tell Maya the code is 321" }),
    ]);
    expect(llm.requests.length).toBeGreaterThan(0);
    expect(pending()).toEqual([]);
    expect(tasks()).toEqual([]);
  });

  it("neither a different date nor an unrelated question approves a lone leave request", async () => {
    const { send, pending, decisions, leave } = setup();
    await leave();
    await send(alex, "hi");
    for (const text of ["Monday is fine", "yes for Monday", "Monday and Friday are fine", "are we ok for payroll?", "ok please show the schedule"]) {
      await send(alex, text, [yes("Maya")]);
      expect(decisions()).toEqual([{ who: "ct-t1", decision: null }]);
      expect(pending()).toEqual([]);
    }
    await send(alex, "Friday is fine", [yes("Maya")]);
    expect(decisions()).toEqual([{ who: "ct-t1", decision: "yes" }]);
  });

  it("doesn't approve old dates or use a previous week's identical day as an excuse for a new approval", async () => {
    const { send, decisions, leave, later } = setup();
    await leave();
    await send(alex, "hi");
    later(7);
    await send(alex, "yes", [yes("Maya")]);
    expect(decisions()[0]).not.toMatchObject({ decision: "yes" });
    await leave();
    await send(alex, "hi");
    await send(alex, "Friday is fine", [yes("Maya")]);
    expect(decisions()[1]).toMatchObject({ decision: "yes" });
  });

  it("doesn't complete a task for a similarly-worded question, unrelated past action or conflicting numbers", async () => {
    const { send, tasks, create } = setup();
    await create();
    await send(maya, "hi");
    const done = [act("change_task", { change: "done", task: "check the projector" })];
    for (const text of ["#1 is done?", "I asked about the projector", "I checked my phone", "mark #1 and #999 done", "I was told it's done", "the store is closed", "I finished my coffee"]) {
      await send(maya, text, done);
      expect(tasks()).toEqual([{ assignee: "ct-t1", status: "open" }]);
    }
  });

  it("keeps a personal follow-up about someone else assigned to the sender", async () => {
    const { send, tasks, pending } = setup();
    await send(alex, "remind me to check in on Maya", [act("create_task", { task: "check in on Maya", person: "me" })], "tasks");
    expect(tasks()).toEqual([{ assignee: "ct-owner", status: "open" }]);
    expect(pending()).toEqual([]);
  });

  it("a task's subject cannot become its assignee, and a negated assignment does nothing", async () => {
    const { send, tasks } = setup();
    for (const text of ["Give Maya a task to call Jordan", "Don't give Jordan a task to call Maya", "Ask Maya to check in with Jordan"]) {
      await send(alex, text, [act("create_task", { task: text.includes("check in") ? "check in with Jordan" : "call Jordan", person: "Jordan" })]);
      expect(tasks().some((t) => (t as { assignee: string }).assignee === "ct-t2")).toBe(false);
    }
  });

  it("doesn't send a guessed employee's approval for a private status query", async () => {
    const { send, pending, decisions } = setup();
    await send(maya, "ask Alex if we can get more chairs", [ask("Alex", "can we get more chairs?")]);
    await send(alex, "hi");
    await send(alex, "is anyone waiting for me to reply?", [yes("Maya")]);
    expect(decisions()[0]).toMatchObject({ decision: null });
    expect(pending()).toEqual([]);
  });

  it.each([
    ["tell Maya bring milk", pass("Jordan")],
    ["tell Maya that Jordan needs milk", pass("Jordan", "Jordan needs milk")],
    ["don't tell Jordan bring milk", pass("Jordan")],
    ["she said “tell Jordan bring milk”", pass("Jordan")],
    ["tell Maya that everyone needs milk", pass("everyone")],
    ["ask Maya if Jordan can cover", ask("Jordan", "can Jordan cover")],
    ["Jordan needs milk", pass("Jordan")],
    ["ask the manager for coverage", ask("Maya", "for coverage")],
  ] as const)("never sends an unsupported relay for %s", async (text, inferred) => {
    const { send, pending } = setup();
    await send(alex, text, [inferred]);
    expect(pending()).toEqual([]);
  });

  it("does not send other recipients' words or distort their instructions", async () => {
    const { send, pending } = setup();
    await send(alex, "tell Jordan don't bring milk and tell Maya open the door", [pass("Jordan", "bring milk"), pass("Maya", "open the door")]);
    expect(pending()).toEqual([{ id: "ct-t2", text: "don't bring milk" }, { id: "ct-t1", text: "open the door" }]);
  });

  it.each(["yes if she finds coverage", "yes but only until noon", "maybe", "ok no", "he said yes", "yes?"])(
    "asks for a clear answer instead of approving %s", async (text) => {
      const { send, leave, pending, decisions } = setup();
      await leave();
      await send(alex, "hi");
      const out = await send(alex, text, [yes("Maya"), act("list_tasks", { person: "me" })]);
      expect(out.reply).toMatch(/yes or (?:a )?no/i);
      expect(decisions()).toStrictEqual([{ who: "ct-t1", decision: null }]);
      expect(pending()).toEqual([]);
    });

  it("requires evidence from the named recipient of a decision", async () => {
    const { send, leave, decisions } = setup();
    await leave();
    await send(jordan, "can i take Monday off?", [ask("the manager", "can i take Monday off?")]);
    await send(alex, "hi");
    await send(alex, "yes to Jordan", [yes("Maya")]);
    expect(decisions()).toEqual([{ who: "ct-t1", decision: null }, { who: "ct-t2", decision: "yes" }]);
  });

  it("does not apply a previous yes to a new question or a conditional reversal", async () => {
    const { send, leave, decisions } = setup();
    await leave();
    await send(alex, "hello");
    await send(alex, "yes", [yes("Maya")]);
    await send(alex, "actually no if I need her Friday", [act("answer_request", { answer: "no" })]);
    expect(decisions()).toEqual([{ who: "ct-t1", decision: "yes" }]);
  });

  it("long outstanding questions can still be answered after restart-age history windows", async () => {
    const { send, decisions, later } = setup();
    await send(maya, "ask Alex if we can get more chairs", [ask("Alex", "can we get more chairs?")]);
    later(26);
    await send(alex, "hi");
    await send(alex, "yes to Maya", [yes("Maya")]);
    expect(decisions()).toEqual([{ who: "ct-t1", decision: "yes" }]);
  });

  it("two Fridays in different weeks are distinct requests", async () => {
    const { leave, decisions, later } = setup();
    await leave();
    later(7);
    await leave();
    expect(decisions()).toHaveLength(2);
  });

  it.each(["ask_person", "pass_message"] as const)("routes cover requests to the manager, shares only the shift even if read as %s", async (intent) => {
    const { send, pending } = setup();
    const text = "yo can someone cover my Wednesday shift, I have a dentist appt";
    await send(jordan, text, [ask("someone", text)]);
    expect(pending()).toMatchObject([{ id: "ct-owner" }]);
    await send(alex, "hey");
    await send(alex, "ask Priya if she can", [act(intent, { person: "Priya Shah", text: "if she can" })]);
    expect(pending()).toMatchObject([{ id: "ct-t3", text: expect.stringMatching(/Jordan.*Wed.*shift|Jordan.*shift.*Wed/i) }]);
    expect((await send(priya, "hi")).reply).not.toMatch(/dentist/);
  });

  it("completes the assignment and informs the creator once, even if the model also proposed a relay", async () => {
    const { send, pending, tasks, create } = setup();
    await create();
    await send(maya, "hey");
    const text = "I finished it let him know";
    const out = await send(maya, text, [pass("Alex", text)]);
    expect(out.reply).toMatch(/#1.*done/);
    expect(tasks()).toEqual([{ assignee: "ct-t1", status: "done" }]);
    expect(pending()).toEqual([{ id: "ct-owner", text: "Maya finished #1 check the projector." }]);
  });

  it.each(["what's on my plate?", "show my tasks"])("merges a task notice for %s, preserving the sender and instructions", async (query) => {
    const { send, pending, create } = setup();
    await create();
    await send(alex, "tell Maya bring milk", [pass("Maya")]);
    const out = await send(maya, query, [act("list_tasks", { person: "me" })], "tasks");
    expect(out.reply).toMatch(/You have 1 open task.*Alex gave you a task: #1 check the projector.*Alex says: "bring milk"/s);
    expect(out.reply?.match(/check the projector/g)).toHaveLength(1);
    expect(pending()).toEqual([]);
  });


  it("cannot finish a different task if given a missing number or conditional completion", async () => {
    const { send, tasks, create } = setup();
    await create();
    await send(maya, "hi");
    const done = [act("change_task", { change: "done", task: "check the projector" })];
    for (const text of ["mark #999 done", "is it done?", "I haven't finished it yet", "once I finish it I'll let him know"]) {
      await send(maya, text, done);
      expect(tasks()).toEqual([{ assignee: "ct-t1", status: "open" }]);
    }
  });

  it("a schedule swap must never reassign an unrelated task", async () => {
    const { send, tasks, create } = setup();
    await create("Jordan");
    const out = await send(alex, "swap Maya and Lucas on Wednesday", [act("change_task", { change: "assign", person: "Maya" })]);
    expect(out.reply).not.toMatch(/projector/i);
    expect(tasks()).toEqual([{ assignee: "ct-t2", status: "open" }]);
  });

  it("a named task cannot be handed to a different employee selected by a model", async () => {
    const { send, tasks } = setup();
    await send(alex, "give Jordan a task to check the projector", [act("create_task", { task: "check the projector", person: "Maya" })]);
    expect(tasks().some((t) => (t as { assignee: string }).assignee === "ct-t1")).toBe(false);
  });

  it("never reassigns an already completed task on a delayed handoff approval", async () => {
    const { send, tasks, create, pending } = setup();
    await create("Jordan");
    await send(jordan, "hey");
    await send(jordan, "can Maya take the projector task", [act("change_task", { change: "assign", person: "Maya", task: "projector" })]);
    await send(alex, "hi");
    await send(jordan, "I finished #1", [act("change_task", { change: "done", task: "projector" })]);
    await send(alex, "yes", [yes("Jordan")]);
    expect(tasks()).toEqual([{ assignee: "ct-t2", status: "done" }]);
    expect(pending().map((m) => m.id)).not.toContain("ct-t1");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { callTools, MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { COMPANIES, testRuntime, type TestRuntime } from "./helpers";

// Skip the classifier to exercise the exact fallback used by a failed interpreter.
// The model deliberately attempts a plausible but incorrect task write.
let rt: TestRuntime;
afterEach(() => rt?.db.close());
function scenario(chatType: "dm" | "group" = "dm", sender = "+13105550401") {
  const steps: ScriptStep[] = [];
  rt = testRuntime(new MockLLMClient(steps), { interpreter: null, memoryAutoConsolidate: false });
  let seq = 0;
  const send = (text: string, tool: string, input: unknown) => {
    steps.push(callTools([tool, input]), say("Done."));
    return rt.imessage.handle({
      conversationId: "desk", messageId: "task-" + ++seq, sender, chatType,
      text: chatType === "group" ? "@Along " + text : text,
    });
  };
  const create = (text: string, assignee = "Maya", fields = {}) =>
    send(text, "create_ticket", { title: "Call Jordan", assignee, ...fields });
  const update = (text: string, fields: Record<string, unknown>) => send(text, "update_ticket", { ticketId: 1, ...fields });
  const tasks = () => rt.db.prepare("SELECT id, title, status, assignee_employee_id AS owner, due_date AS due, due_time AS time FROM tickets WHERE company_id = ? ORDER BY id").all(COMPANIES.crunch);
  return { send, create, update, tasks };
}

describe.each(["dm", "group"] as const)("Grounding fallback task writes in a staff %s", (audience) => {
  it.each([
    ["Give Maya a task to call Jordan", "Jordan"],
    ["Give Maya or Jordan a task to call Jordan", "Maya"],
    ["Create a task to call Jordan and assign it to Maya", "Alex"],
    ["Give Maya a task to call Jordan. Actually give it to Alex.", "Maya"],
    ["Create a task for Maya to call Jordan", "Alex"],
    ["Give me a task to call Jordan", "Jordan"],
    ["Give Maya a task not to call Jordan", "Maya"],
    ["Get Maya's number to call Jordan", "Maya"],
    ["Can you get me Jordan's number to call Jordan?", "Alex"],
    ["Create a task for Maya to call Jordan if the office approves", "Maya"],
  ])("rejects an invented assignee or inverted intent for %s", async (text, assignee) => {
    const { create, tasks } = scenario(audience);
    const turn = await create(text, assignee);
    expect(turn.turn?.toolResults[0]?.ok).toBe(false);
    expect(tasks()).toEqual([]);
  });
  it.each([
    "Give Maya a task to call Jordan, hold off for now",
    "Give Maya a task to call Jordan. Actually never mind.",
    "Give Maya a task to call Jordan, ignore that",
    "Give Maya a task to call Jordan without notifying her",
    "Give Maya a task to call Jordan without letting her know",
    "Give Maya a task to call Jordan but no DM",
    "Give Maya a task to call Jordan, no notification",
  ])("prevents assignments and notifications after %s", async (text) => {
    const { create, tasks } = scenario(audience);
    const turn = await create(text);
    if (audience === "group") {
      expect(turn.route).toBe("understood");
      expect(turn.reply).toMatch(/unchanged/i);
      expect(turn.turn).toBeUndefined();
    } else {
      expect(turn.turn?.toolResults[0]?.ok).toBe(false);
    }
    expect(tasks()).toEqual([]);
    expect(turn.outbound ?? []).toEqual([]);
    expect(rt.db.prepare("SELECT id FROM pending_relays").all()).toEqual([]);
  });
  it.each(["Assign task #1 to Maya to call Jordan", "Give Maya ticket 42 to call Jordan"])(
    "never creates a task in response to an assignment by number, %s", async (text) => {
      const { create, tasks } = scenario(audience);
      await create(text);
      expect(tasks()).toEqual([]);
    });
  it.each([
    ["Create a task for Maya to call Jordan tomorrow", { dueDate: "2026-11-21" }],
    ["Create a task for Maya to call Jordan tomorrow at 9am", { dueTime: "17:00" }],
    ["Create a task for Maya to call Jordan", { description: "Jordan owes $500" }],
    ["Create a task for Maya to call Jordan on 1234567", { title: "Call Jordan 1234568" }],
    ["Create a task for Maya to call Jordan", { title: "Never call Jordan" }],
    ["Give Maya a task to call Jordan", { title: "Call Maya" }],
    ["Create a task for Maya to email Jordan", { title: "Call Jordan" }],
    ["Create a task for Maya to call Jordan", { status: "done" }],
  ] as const)("rejects an invented field in %s", async (text, fields) => {
    const { create, tasks } = scenario(audience);
    await create(text, "Maya", fields);
    expect(tasks()).toEqual([]);
  });

  it("respects a refusal even when the same text contains a genuine issue", async () => {
    const { send, tasks } = scenario(audience);
    await send("The printer is broken but don't create a task", "create_ticket", { title: "Repair printer", assignee: "Alex" });
    expect(tasks()).toEqual([]);
  });
  it("keeps an employee's own tasks separate from coworkers' assignments", async () => {
    const { create, tasks } = scenario(audience, "+13105550403");
    await create("Give me a task to call Jordan", "me");
    await create("Give Jordan a task to call Alex", "Jordan", { title: "Call Alex" });
    expect(tasks()).toMatchObject([{ title: "Call Jordan", owner: "ct-t1" }]);
  });

  it("creates a task for the actual assignee, then reassigns and closes that task", async () => {
    const { create, update, tasks } = scenario(audience);
    expect((await create("Create a task for Maya to call Jordan")).turn?.toolResults[0]?.ok).toBe(true);
    expect(tasks()).toMatchObject([{ id: 1, owner: "ct-t1", status: "open" }]);
    expect((await update("Reassign task #1 to Jordan", { assignee: "Jordan" })).turn?.toolResults[0]?.ok).toBe(true);
    expect((await update("Mark task #1 done", { status: "done" })).turn?.toolResults[0]?.ok).toBe(true);
    expect(tasks()).toMatchObject([{ id: 1, owner: "ct-t2", status: "done" }]);
  });
  it("allows a clear personal task with a relative deadline and an explicit time", async () => {
    const { create, update, tasks } = scenario(audience);
    await create("Give me a task to call Jordan tomorrow at 9am", "me", { dueDate: "2026-11-19", dueTime: "09:00" });
    expect(tasks()).toMatchObject([{ id: 1, owner: "ct-owner", due: "2026-11-19", time: "09:00" }]);
    await update("Move the deadline for task #1 to Friday at 2pm", { dueDate: "2026-11-20", dueTime: "14:00" });
    expect(tasks()).toMatchObject([{ id: 1, owner: "ct-owner", due: "2026-11-20", time: "14:00" }]);
  });
  it("distinguishes a genuine fault from a refusal to report it", async () => {
    const { send, tasks } = scenario(audience);
    await send("The projector is not working", "create_ticket", { title: "Repair projector", assignee: "Alex" });
    await send("The coffee machine isn't working", "create_ticket", { title: "Fix coffee machine", assignee: "Alex" });
    await send("The printer is broken, no ticket please", "create_ticket", { title: "Repair printer", assignee: "Alex" });
    expect(tasks()).toMatchObject([{ title: "Repair projector", owner: "ct-owner" }, { title: "Fix coffee machine", owner: "ct-owner" }]);
  });
  it.each(["I'm not working Friday", "I won't work Monday", "We are out of time", "We just broke up"])(
    "does not report casual discussion or availability as a fault for %s", async (text) => {
      const { send, tasks } = scenario(audience);
      await send(text, "create_ticket", { title: text, assignee: "Alex" });
      expect(tasks()).toEqual([]);
    },
  );
  it("never clears an existing due date during reassignment", async () => {
    const { create, update, tasks } = scenario(audience);
    await create("Create a task for Maya to call Jordan tomorrow", "Maya", { dueDate: "2026-11-19" });
    await update("Move task #1 to Jordan", { assignee: "Jordan", dueDate: null });
    expect(tasks()).toMatchObject([{ owner: "ct-t1", due: "2026-11-19" }]);
  });
  it("refuses to guess a task when an unnumbered completion matches two", async () => {
    const { create, update, tasks } = scenario(audience);
    await create("Create a task for Maya to call Jordan");
    await create("Create a task for Alex to call Jordan", "Alex");
    await update("I called Jordan", { status: "done" });
    expect(tasks()).toMatchObject([{ status: "open" }, { status: "open" }]);
  });

  it.each([
    ["Mark task #1 not done", { status: "done" }],
    ["I finished the report but still need to call Jordan", { status: "done" }],
    ["I finished the invoice, task #1 is still pending", { status: "done" }],
    ["Mark task #1 done after I check", { status: "done" }],
    ["Mark task #1 in progress", { status: "done" }],
    ["Mark task #1 postponed", { status: "done" }],
    ["Mark task #1 and 2 done", { status: "done" }],
    ["Move the deadline on task #1 to tomorrow", { dueDate: "2026-11-20" }],
    ["Move the deadline on task #1 to tomorrow", { dueTime: "13:00" }],
    ["Mark task #1 done", { status: "done", assignee: "Jordan" }],
    ["Mark task #1 done", { status: "done", title: "Mark task done" }],
    ["Mark task #2 done", { status: "done" }],
    ["Reassign task #1 to Jordan", { assignee: "Alex" }],
    ["Mark task #1 and task #2 done", { status: "done" }],
  ] as const)("does not change the wrong task or apply unrequested fields for %s", async (text, proposed) => {
    const { create, update, tasks } = scenario(audience);
    await create("Create a task for Maya to call Jordan");
    const before = tasks();
    expect(before).toHaveLength(1);
    expect((await update(text, proposed)).turn?.toolResults[0]?.ok).toBe(false);
    expect(tasks()).toEqual(before);
  });
});

it("uses the immediately preceding task for a direct answer to an assignee question", async () => {
  rt = testRuntime(new MockLLMClient([
    say("Who should I give this task to?"),
    callTools(["create_ticket", { assignee: "Maya", title: "Call Jordan" }]), say("Done."),
  ]), { interpreter: null, memoryAutoConsolidate: false });
  const send = (text: string, messageId: string) => rt.imessage.handle({
    sender: "+13105550401", conversationId: "follow", messageId, text,
  });
  await send("Create a task to call Jordan", "follow-1");
  const follow = await send("Maya", "follow-2");
  expect(follow.turn?.toolResults[0]).toMatchObject({ ok: true, output: {
    ticket: { title: "Call Jordan", assigneeEmployeeId: "ct-t1" },
  } });
});

it("a mistaken direct classification cannot create or close a retracted or silent assignment", async () => {
  let change = false, sequence = 0;
  rt = testRuntime(new MockLLMClient([]), {
    interpreter: { interpret: async () => ({ topic: "tasks", acts: [{
      intent: change ? "change_task" : "create_task", person: "Maya", task: "check chairs",
      change: change ? "done" : "none", text: "", due: "", answer: "none",
    }] }) },
  });
  const send = (text: string) => rt.imessage.handle({
    sender: change ? "+13105550403" : "+13105550401", conversationId: change ? "maya" : "alex",
    messageId: "private-" + ++sequence, text,
  });
  const tasks = () => rt.db.prepare("SELECT id, status FROM tickets").all();
  const notices = () => rt.db.prepare("SELECT id FROM pending_relays").all();
  for (const text of [
    "Give Maya a task to check chairs without notifying her",
    "Give Maya a task to check chairs. Never mind.",
    '“Give Maya a task to check chairs”',
    "Assign task #1 to Maya to check chairs",
  ]) {
    await send(text);
    expect(tasks(), text).toEqual([]);
    expect(notices(), text).toEqual([]);
  }
  await send("Give Maya a task to check chairs");
  expect(tasks()).toEqual([{ id: 1, status: "open" }]);
  const initial = notices();
  expect(initial).toHaveLength(1);
  change = true;
  for (const text of ["Mark #1 done. Ignore that.", "Mark #1 done, no notification", "I finished the invoice, task #1 is still pending"]) {
    await send(text);
    expect(tasks(), text).toEqual([{ id: 1, status: "open" }]);
    expect(notices(), text).toEqual(initial);
  }
});

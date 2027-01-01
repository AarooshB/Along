import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImessageInbound } from "../src/channels/imessageGateway";
import { InMemoryPendingRelayStore, SqlitePendingRelayStore } from "../src/channels/pendingRelays";
import { config } from "../src/config";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import type { Act, Understanding } from "../src/understanding/types";
import { COMPANIES, FIXED_NOW, testRuntime, type TestRuntime } from "./helpers";

const alex = "+13105550401";
const maya = "+13105550403";
const company = COMPANIES.crunch;
const act = (intent: Act["intent"], fields: Partial<Act> = {}): Act =>
  ({ intent, person: "", text: "", answer: "none", task: "", change: "none", due: "", ...fields });

let rt: TestRuntime;
afterEach(() => { vi.restoreAllMocks(); rt?.db.close(); });

function fixture(delivery: "pending" | "instant" = "pending", business = false) {
  let seq = 0;
  let now = FIXED_NOW;
  let reading: Understanding | null = null;
  const interpret = vi.fn(async () => reading);
  const llm = new MockLLMClient([say("On Saturday and Sunday we open at 9am."), say("How can I help?")]);
  rt = testRuntime(llm, {
    clock: () => now, interpreter: { interpret }, memoryAutoConsolidate: false,
    config: {
      imessage: { ...config.imessage, relay: delivery },
      ...(business ? { business: { ...config.business, enabled: true, apiToken: "fixture", email: "mock", browser: "off" } } : {}),
    },
  });
  async function send(text: string, acts?: Act[], extra: Partial<ImessageInbound> = {}) {
    reading = acts ? { acts, topic: "tasks" } : null;
    return rt.imessage.handle({ conversationId: "support-thread", messageId: `staff-${++seq}`, sender: alex, text, ...extra },
      { queueRelays: delivery === "instant" });
  }
  const relays = () => rt.db.prepare(
    "SELECT to_employee_id AS recipient, text FROM pending_relays WHERE company_id = ? AND delivered_at IS NULL ORDER BY id",
  ).all(company);
  const tickets = () => rt.services.tickets.listTickets({ companyId: company, actor: { userId: "crunch-manager", role: "manager" } });
  const add = (title: string) => send(`Create a task for me to ${title}`, [act("create_task", { person: "me", task: title })]);
  const advance = (minutes: number) => { now = new Date(now.getTime() + minutes * 60_000); };
  return { send, relays, tickets, add, advance, interpret, llm };
}

describe("Follow-up slots in staff DMs", () => {
  it("uses an exact teammate's name to finish an explicitly requested relay with no model call", async () => {
    const { send, relays, interpret, llm } = fixture();
    expect((await send("Tell someone the delivery came", [act("pass_message", { text: "the delivery came" })])).reply)
      .toBe("Who should I tell?");
    expect(relays()).toEqual([]);
    const response = await send("Maya", undefined, { messageId: "the-name" });
    expect(response.reply).toMatch(/tell Maya.*the delivery came/);
    expect(await send("Maya", undefined, { messageId: "the-name" })).toEqual(response);
    expect(relays()).toEqual([{ recipient: "ct-t1", text: "the delivery came" }]);
    expect(interpret).toHaveBeenCalledTimes(1);
    expect(llm.callCount).toBe(0);
  });

  it("previews a bare message body and sends those exact words only after yes", async () => {
    const { send, relays, interpret } = fixture();
    expect((await send("Tell Maya", [act("pass_message", { person: "Maya" })])).reply).toBe("What should I tell Maya?");
    expect((await send("The delivery came")).reply).toMatch(/Tell Maya “The delivery came”\? Reply yes/);
    expect(relays()).toEqual([]);
    expect((await send("yes")).reply).toMatch(/I'll tell Maya/);
    expect(relays()).toEqual([{ recipient: "ct-t1", text: "The delivery came" }]);
    expect(interpret).toHaveBeenCalledTimes(1);
  });

  it("answers whether a relay went through without sending it or losing the preview", async () => {
    const { send, relays, interpret } = fixture();
    await send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    await send("The front desk keys are on the hook.");
    expect((await send("Did that go through?")).reply).toBe("Nothing has been sent. Reply yes to send the message, or cancel to drop it.");
    expect((await send("Has Maya seen it?")).reply).toMatch(/Nothing has been sent/);
    expect(relays()).toEqual([]);
    await send("yes");
    expect(relays()).toEqual([{ recipient: "ct-t1", text: "The front desk keys are on the hook." }]);
    expect((await send("Did that go through?")).reply).toMatch(/held for their next DM/);
    expect((await send("Has she seen it?")).reply).toMatch(/held for their next DM/);
    await send("hi", undefined, { sender: maya, conversationId: "maya-private" });
    expect((await send("Did Maya get it?")).reply).toBe("I included it in a reply to them. I can’t tell whether they received or read that reply.");
    expect(relays()).toEqual([]);
    expect(interpret).toHaveBeenCalledTimes(1);
  });

  it("lets a new request take over, and drops a preview on cancellation", async () => {
    const { send, relays, tickets } = fixture();
    const prompt = () => send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    await prompt();
    await send("Add a task for me to count the cash", [act("create_task", { person: "me", task: "count the cash" })]);
    expect(await tickets()).toMatchObject([{ title: "count the cash" }]);
    expect(relays()).toEqual([]);
    await prompt();
    await send("The delivery came");
    expect((await send("Actually, never mind")).reply).toMatch(/dropped/);
    await send("yes");
    expect(relays()).toEqual([]);
  });

  it("binds a pending recipient to the actor, channel, DM thread and expiry", async () => {
    const { send, relays, advance } = fixture();
    await send("Tell someone the delivery came", [act("pass_message")]);
    await send("Jordan", [act("other")], { sender: maya });
    await send("Maya", [act("other")], { channel: "whatsapp" });
    await send("Maya", [act("other")], { conversationId: "other-thread" });
    await send("Maya", [act("other")], { chatType: "group" });
    expect(relays()).toEqual([]);
    advance(16);
    await send("Maya", [act("other")]);
    expect(relays()).toEqual([]);
  });

  it("rechecks permission before handing a pending message to a teammate", async () => {
    const { send, relays } = fixture();
    await send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    await send("The delivery came");
    const normal = rt.registry.allowsWithoutApproval.bind(rt.registry);
    vi.spyOn(rt.registry, "allowsWithoutApproval").mockImplementation((tool, ...args) =>
      tool !== "message_person" && normal(tool, ...args));
    expect((await send("yes")).reply).toMatch(/permission/i);
    expect(relays()).toEqual([]);
  });

  it("renames the requested task from a short title and never creates a replacement", async () => {
    const { send, tickets, add, interpret } = fixture();
    await add("Count cups");
    await add("Count coins");
    expect((await send("Rename task #1", [act("change_task", { task: "#1", change: "rename" })])).reply)
      .toBe("What should I call #1 instead?");
    expect((await send("“Count mugs”")).reply).toBe("Renamed it: #1 Count mugs.");
    expect(await tickets()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 1, title: "Count mugs" }), expect.objectContaining({ id: 2, title: "Count coins" }),
    ]));
    expect(await tickets()).toHaveLength(2);
    expect(interpret).toHaveBeenCalledTimes(3);
  });

  it("asks on an ambiguous date, takes the short resolution and preserves the existing clock", async () => {
    const { send, tickets, add, interpret } = fixture();
    await add("Count cups");
    await send("Move #1 to Friday at 5pm", [act("change_task", { change: "due", due: "Friday at 5pm" })]);
    expect((await send("Move #1 to Monday or Tuesday", [act("change_task", { change: "due", due: "Monday" })])).reply)
      .toMatch(/When should #1/);
    expect(await tickets()).toMatchObject([{ dueDate: "2026-11-20", dueTime: "17:00" }]);
    expect((await send("Tuesday")).reply).toMatch(/Tue Nov 24/);
    expect(await tickets()).toMatchObject([{ dueDate: "2026-11-24", dueTime: "17:00" }]);
    await send("Move it to 3pm", [act("change_task", { task: "Count cups", change: "due", due: "3pm" })]);
    expect(await tickets()).toMatchObject([{ dueDate: "2026-11-24", dueTime: "15:00" }]);
    expect(interpret).toHaveBeenCalledTimes(4);
  });

  it("keeps the explicit day while clarifying an unqualified clock and applies a later correction", async () => {
    const { send, add, tickets } = fixture();
    await add("Count cups");
    await send("Move #1 to Friday at 3", [act("change_task", { change: "due", due: "Friday" })]);
    expect(await tickets()).toMatchObject([{ dueDate: null, dueTime: null }]);
    await send("3pm");
    expect(await tickets()).toMatchObject([{ dueDate: "2026-11-20", dueTime: "15:00" }]);
    await send("Move #1 to Friday, actually Monday", [act("change_task", { change: "due", due: "Friday" })]);
    expect(await tickets()).toMatchObject([{ dueDate: "2026-11-23", dueTime: "15:00" }]);
  });
});

describe("Relay decisions when other work is pending", () => {
  const privateNote = "The delivery came.";
  const taskProposal = "Propose tasks from this message: Maya will order paper.";

  it.each(["cancel", "cancel that", "don't send it", "Please cancel"])("drops the current relay on %s and leaves the separate approval waiting", async (decision) => {
    const { send, relays, tickets, llm } = fixture("pending", true);
    expect((await send(taskProposal)).reply).toContain("Proposed tasks");
    await send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    expect((await send(privateNote)).reply).toContain("Reply yes");
    expect(await send(decision)).toMatchObject({ route: "understood", reply: "Okay, I dropped that request." });
    expect((await send("Show my pending approvals")).reply).toContain("order paper");
    expect(relays()).toEqual([]);
    expect(await tickets()).toEqual([]);
    expect(llm.callCount).toBe(0);
  });

  it.each(["yes", "yes, send it"])("sends only the reviewed relay on %s", async (decision) => {
    const { send, relays, tickets, llm } = fixture("pending", true);
    await send(taskProposal);
    await send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    await send(privateNote);
    expect((await send(decision)).reply).toMatch(/I'll tell Maya/);
    expect(relays()).toEqual([{ recipient: "ct-t1", text: privateNote }]);
    expect((await send("Show my pending approvals")).reply).toContain("order paper");
    expect(await tickets()).toEqual([]);
    expect(llm.callCount).toBe(0);
  });

  it("asks for the missing recipient or message instead of treating yes as approval or forwarding it", async () => {
    const { send, relays, tickets, llm } = fixture("pending", true);
    await send(taskProposal);
    expect((await send("Tell someone the delivery came", [act("pass_message", { text: "the delivery came" })])).reply)
      .toBe("Who should I tell?");
    expect((await send("yes, send it")).reply).toBe("Who should I tell?");
    expect(relays()).toEqual([]);
    expect((await send("cancel")).reply).toBe("Okay, I dropped that request.");
    await send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    expect((await send("yes")).reply).toContain("waiting for the message");
    expect(relays()).toEqual([]);
    expect((await send("Show my pending approvals")).reply).toContain("order paper");
    expect(await tickets()).toEqual([]);
    expect(llm.callCount).toBe(0);
  });

  it("lets a staff member cancel their own relay without model interpretation", async () => {
    const { send, relays, interpret, llm } = fixture();
    const dm = { sender: maya, conversationId: "maya-private" };
    await send("Tell Jordan", [act("pass_message", { person: "Jordan" })], dm);
    expect((await send(privateNote, undefined, dm)).reply).toContain("Reply yes");
    expect((await send("cancel that", undefined, dm)).reply).toBe("Okay, I dropped that request.");
    expect(relays()).toEqual([]);
    expect(interpret).toHaveBeenCalledOnce();
    expect(llm.callCount).toBe(0);
  });

  it.each(["code", "number"] as const)("still makes an explicit approval by %s during a relay preview", async (selection) => {
    const { send, relays, tickets, llm } = fixture("pending", true);
    const proposal = await send(taskProposal);
    const code = /\bAPPROVE ([a-f\d]{32})\b/i.exec(proposal.reply ?? "")?.[1];
    expect(code).toBeDefined();
    await send("Show my pending approvals");
    await send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    await send(privateNote);
    const decision = selection === "code" ? `APPROVE ${code}` : "approve item 1";
    expect((await send(decision)).route).toBe("approval");
    expect(await tickets()).toMatchObject([{ title: "order paper." }]);
    expect(relays()).toEqual([]);
    expect(llm.callCount).toBe(0);
  });

  it("does not intercept a bare approval cancellation after a verified task assignment", async () => {
    const { send, add, relays, tickets } = fixture("pending", true);
    await send(taskProposal);
    await add("Count cups");
    expect((await send("cancel")).reply).toContain("I canceled that pending action");
    expect(await tickets()).toMatchObject([{ title: "Count cups" }]);
    expect(relays()).toEqual([]);
  });

  it("leaves an expired preview untouched when a late yes arrives", async () => {
    const { send, advance, relays } = fixture();
    await send("Tell Maya", [act("pass_message", { person: "Maya" })]);
    await send(privateNote);
    advance(16);
    expect((await send("yes")).reply).not.toMatch(/I'll tell Maya/);
    expect(relays()).toEqual([]);
  });
});

describe("Private status of the last direct relay", () => {
  it("uses the most recent exact relay record without exposing the message or resending it", async () => {
    const { send, relays, interpret, llm } = fixture();
    await send("Tell Maya the first key was found", [act("pass_message", { person: "Maya", text: "the first key was found" })]);
    await send("hi", undefined, { sender: maya, conversationId: "maya-private" });
    await send("Tell Maya the second key was found", [act("pass_message", { person: "Maya", text: "the second key was found" })]);
    const status = await send("Has Maya seen my message?");
    expect(status.reply).toMatch(/held for their next DM/);
    expect(status.reply).not.toMatch(/key|\+1/);
    expect(relays()).toEqual([{ recipient: "ct-t1", text: "the second key was found" }]);
    expect(interpret).toHaveBeenCalledTimes(2);
    expect(llm.callCount).toBe(0);
  });

  it("reports an unavailable lookup without retrying the relay and can answer again", async () => {
    const { send, relays, interpret } = fixture();
    await send("Tell Maya we're closing at eight", [act("pass_message", { person: "Maya", text: "we're closing at eight" })]);
    vi.spyOn(SqlitePendingRelayStore.prototype, "status").mockImplementationOnce(() => { throw new Error("fixture read failure"); });
    expect((await send("Did that go through?")).reply).toMatch(/couldn’t verify/);
    expect((await send("Did that go through?")).reply).toMatch(/held for their next DM/);
    expect(relays()).toEqual([{ recipient: "ct-t1", text: "we're closing at eight" }]);
    expect(interpret).toHaveBeenCalledTimes(1);
  });

  it("discards acknowledged in-memory messages and does not claim a status afterward", () => {
    fixture();
    const store = new InMemoryPendingRelayStore();
    const id = store.record(company, { kind: "said", toEmployeeId: "ct-t1", fromName: "Alex", text: "closing at eight" });
    expect(store.status(company, "ct-t1", id)).toBe("held");
    store.acknowledge(company, "ct-t1", [id]);
    expect(store.pending(company, "ct-t1")).toEqual([]);
    expect(store.status(company, "ct-t1", id)).toBeUndefined();
  });

  it("never links a different sender, person, app, thread or an expired message", async () => {
    const { send, advance } = fixture();
    const sent = () => send("Tell Maya the code is in the vault", [act("pass_message", { person: "Maya", text: "the code is in the vault" })]);
    const check = (text: string, extra?: Partial<ImessageInbound>) => send(text, [act("check_messages")], extra);
    const exact = /held for their next DM|included it in a reply|code is in the vault/;
    await sent();
    for (const extra of [{ sender: "+13105550404" }, { channel: "whatsapp" }, { conversationId: "somewhere-else" }, { chatType: "group" }] as const) {
      expect((await check("Did that go through?", extra)).reply ?? "").not.toMatch(exact);
    }
    expect((await check("Did Jordan get it?")).reply).not.toMatch(exact);
    await sent();
    advance(16);
    expect((await check("Has Maya seen it?")).reply).not.toMatch(exact);
  });

  it.each([
    ["accepted", /provider accepted it.*can’t tell whether/],
    ["failed", /send failed/],
    ["uncertain", /send result was uncertain.*can’t verify/],
  ] as const)("reports the exact outbox state after %s without claiming anyone read it", async (settled, expected) => {
    const { send, relays, interpret } = fixture("instant");
    const extra = { channel: "whatsapp" } as const;
    await send("Tell Maya the first key was found", [act("pass_message", { person: "Maya", text: "the first key was found" })], extra);
    expect((await send("Did that go through?", undefined, extra)).reply).toMatch(/queued to send/);
    expect(relays()).toEqual([]);
    const [item] = await rt.imessage.outbox("whatsapp");
    expect(item).toBeDefined();
    expect((await send("Did that go through?", undefined, extra)).reply).toMatch(/picked up the send request/);
    await rt.imessage.outboxResult(item.id, settled);
    const outboxState = () => rt.db.prepare("SELECT id, kind, status, attempts FROM outbox ORDER BY id").all();
    const before = outboxState();
    const checked = await send("Has Maya seen it?", undefined, extra);
    expect(checked.reply).toMatch(expected);
    expect(checked.reply).not.toMatch(/first key|\+1/);
    expect(outboxState()).toEqual(before);
    expect(interpret).toHaveBeenCalledTimes(1);
  });

  it("leaves an outstanding question in its own reply workflow", async () => {
    const { send } = fixture();
    await send("Ask Jordan if they can open this Friday", [
      act("ask_person", { person: "Jordan", text: "if they can open this Friday" }),
    ]);
    expect((await send("Who am I waiting to hear back from?", [act("check_messages", { person: "Jordan" })])).reply)
      .toMatch(/Jordan hasn’t answered|Jordan hasn't answered/);
  });
});

describe("Explicit corrections to the most recent verified assignment", () => {
  it("changes the named assignee without creating a second task or changing the deadline", async () => {
    const { send, tickets, interpret } = fixture();
    await send("Give Jordan a task to reset the classroom by Thursday at 4pm", [
      act("create_task", { person: "Jordan", task: "reset the classroom", due: "Thursday at 4pm" }),
    ]);
    const out = await send("Actually I meant Maya, not Jordan.", [act("other")]);
    expect(out.reply).toMatch(/#1 reset the classroom.*now Maya's/);
    expect((await send("What's the deadline now?")).reply).toMatch(/#1 reset the classroom.*Thu Nov 19 at 4pm/);
    expect((await send("Show me that task.")).reply).toMatch(/#1 reset the classroom.*Maya Patel/);
    expect(await tickets()).toMatchObject([{ id: 1, assigneeEmployeeId: "ct-t1", dueDate: "2026-11-19", dueTime: "16:00" }]);
    expect(interpret).toHaveBeenCalledTimes(1);
  });

  it("keeps the verified task reference through a deadline correction", async () => {
    const { send, tickets } = fixture();
    await send("Give Maya a task to order red binders by tomorrow at 8am", [
      act("create_task", { person: "Maya", task: "order red binders", due: "tomorrow at 8am" }),
    ]);
    await send("Actually make that 11am.", [act("change_task", { change: "due", task: "order red binders", due: "11am" })]);
    await send("Sorry, that's for Jordan, not Maya.");
    expect(await tickets()).toMatchObject([{ id: 1, assigneeEmployeeId: "ct-t2", dueDate: "2026-11-19", dueTime: "11:00" }]);
  });

  it("declines a correction from the wrong thread or after the referenced task changed or expired", async () => {
    const { send, tickets, advance } = fixture();
    const create = (title: string) => send(`Give Jordan a task to ${title}`, [act("create_task", { person: "Jordan", task: title })]);
    const correction = "Actually I meant Maya, not Jordan.";
    await create("reset the classroom");
    expect((await send(correction, undefined, { conversationId: "different" })).reply).toMatch(/Which task/);
    expect((await send(correction, undefined, { channel: "whatsapp" })).reply).toMatch(/Which task/);
    expect((await send(correction, undefined, { sender: maya })).reply).toMatch(/Which task/);
    await rt.services.tickets.updateTicket({ companyId: company, actor: { userId: "crunch-manager", role: "manager" } },
      { ticketId: 1, title: "reset the lab" });
    expect((await send(correction)).reply).toMatch(/changed since/);
    await create("reset the printer");
    advance(16);
    expect((await send(correction)).reply).toMatch(/Which task/);
    expect(await tickets()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 1, title: "reset the lab", assigneeEmployeeId: "ct-t2" }),
      expect.objectContaining({ id: 2, title: "reset the printer", assigneeEmployeeId: "ct-t2" }),
    ]));
  });

  it("does not reassign when the old name is wrong or a new request has taken over", async () => {
    const { send, tickets } = fixture();
    await send("Give Jordan a task to reset the classroom", [
      act("create_task", { person: "Jordan", task: "reset the classroom" }),
    ]);
    expect((await send("Actually I meant Maya, not Priya.")).reply).toMatch(/left it unchanged/);
    await send("What are my tasks?");
    expect((await send("Actually I meant Maya, not Jordan.")).reply).toMatch(/Which task/);
    expect(await tickets()).toMatchObject([{ id: 1, assigneeEmployeeId: "ct-t2" }]);
  });
});

describe("Independent requests in a single staff text", () => {
  it.each([
    ["Can you move #1 to tomorrow and mark #5 done?", 1, "2026-11-19", null, 5],
    ["Can you mark task #2 as done and move #5 to Friday at noon?", 5, "2026-11-20", "12:00", 2],
  ] as const)("updates the two explicitly numbered tasks in %s without the interpreter", async (text, moved, day, time, completed) => {
    const { send, add, tickets, interpret, llm } = fixture();
    for (const title of ["Count cups", "Check float", "Order pads", "Call suppliers", "Order pens"]) await add(title);
    const result = await send(text, [act("change_task", { change: "done", text: "mismatched interpreter result" })]);
    expect(result.reply).toMatch(new RegExp(`#${completed} .* is done`));
    const all = await tickets();
    expect(all.find((ticket) => ticket.id === moved)).toMatchObject({ dueDate: day, dueTime: time, status: "open" });
    expect(all.find((ticket) => ticket.id === completed)).toMatchObject({ status: "done", dueDate: null });
    expect(all.filter((ticket) => ticket.id !== moved && ticket.id !== completed).every((ticket) => ticket.status === "open" && !ticket.dueDate)).toBe(true);
    expect(interpret).toHaveBeenCalledTimes(5);
    expect(llm.callCount).toBe(0);
  });

  it("requires a clear deadline and independent targets before taking the numbered shortcut", async () => {
    const { send, add, tickets } = fixture();
    await add("Count cups");
    await add("Check float");
    expect((await send("Mark #1 done and move #2 to Friday or Saturday")).reply).toMatch(/left both tasks unchanged/i);
    expect((await send("Mark #1 done and move #2 to Friday if Jordan confirms")).reply).toMatch(/left both tasks unchanged/i);
    expect((await send("Move #2 to Friday and mark #1 done if we get approval.")).reply).toMatch(/left both tasks unchanged/i);
    expect((await send("Mark #1 done and move #1 to Friday")).reply).toMatch(/Both changes point to #1/);
    await send("Don't mark #1 done and move #2 to Friday", [
      act("change_task", { change: "done", text: "mark #1 done" }),
      act("change_task", { change: "due", text: "move #2 to Friday", due: "Friday" }),
    ]);
    expect(await tickets()).toEqual(expect.arrayContaining([1, 2].map((id) =>
      expect.objectContaining({ id, status: "open", dueDate: null }))));
  });

  it("applies per-task staff permissions on the numbered path", async () => {
    const { send, tickets } = fixture();
    for (const title of ["Count cups", "Check float"]) await send(`Give Maya a task to ${title}`, [
      act("create_task", { person: "Maya", task: title }),
    ]);
    const result = await send("Can you mark task #1 as done and move #2 to Friday at noon?", undefined, { sender: maya });
    expect(result.reply).toMatch(/#1 Count cups is done/);
    expect(result.reply).toMatch(/can't change #2/i);
    expect(await tickets()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 1, status: "done" }),
      expect.objectContaining({ id: 2, status: "open", dueDate: null }),
    ]));
  });

  it("applies each of two explicit task updates to the task named in its own clause", async () => {
    const { send, add, tickets } = fixture();
    await add("Count cups");
    await add("Check float");
    const updated = await send("Mark #1 done and move #2 to Friday", [
      act("change_task", { task: "#1", change: "done", text: "Mark #1 done" }),
      act("change_task", { task: "#2", change: "due", text: "move #2 to Friday", due: "Friday" }),
    ]);
    expect(updated.reply).toMatch(/#1 Count cups is done[\s\S]+#2 Check float, due Fri Nov 20/);
    expect(await tickets()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 1, status: "done", dueDate: null }),
      expect.objectContaining({ id: 2, status: "open", dueDate: "2026-11-20" }),
    ]));
  });

  it("grounds each assignment to its own addressee and keeps consent with the whole text", async () => {
    const { send, tickets, relays } = fixture();
    const acts = [
      act("create_task", { person: "Maya", task: "count the mugs", text: "Create a task for Maya to count the mugs" }),
      act("create_task", { person: "Jordan", task: "check the till", text: "a task for Jordan to check the till" }),
    ];
    await send("Create a task for Maya to count the mugs and a task for Jordan to check the till, but don't notify anyone", acts);
    expect(await tickets()).toEqual([]);
    expect(relays()).toEqual([]);
    const added = await send("Create a task for Maya to count the mugs and a task for Jordan to check the till", acts);
    expect(added.reply).toMatch(/Added for Maya:[\s\S]+Added for Jordan:/);
    expect(await tickets()).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "count the mugs", assigneeEmployeeId: "ct-t1" }),
      expect.objectContaining({ title: "check the till", assigneeEmployeeId: "ct-t2" }),
    ]));
    expect(await tickets()).toHaveLength(2);
    expect(relays()).toHaveLength(2);
  });

  it("sends the coverage question alone and creates the second task for the sender", async () => {
    const { send, tickets, relays } = fixture();
    const out = await send("Can anyone cover my Friday shift? Also add a task for me to restock paper.", [
      act("ask_person", { person: "the manager", text: "Can anyone cover my Friday shift?" }),
      act("create_task", { person: "me", text: "add a task for me to restock paper", task: "restock paper" }),
    ], { sender: maya });
    expect(out.reply).toMatch(/ask Alex[\s\S]+Added #1 restock paper/);
    expect(relays()).toEqual([{ recipient: "ct-owner", text: "Can anyone cover my Friday shift?" }]);
    expect(await tickets()).toMatchObject([{ title: "restock paper", assigneeEmployeeId: "ct-t1" }]);
  });

  it("recovers a paraphrased read fragment and saves the full exchange in session history", async () => {
    const { send, llm } = fixture();
    const text = "Show my tasks and what are our weekend hours?";
    const out = await send(text, [
      act("list_tasks", { person: "me", text: "Show my tasks" }),
      act("other", { text: "business hours for Saturday and Sunday" }),
    ]);
    expect(out.reply).toBe("You have no open tasks.\n\nOn Saturday and Sunday we open at 9am.");
    expect(llm.requests[0].messages.at(-1)).toMatchObject({ role: "user", content: "what are our weekend hours?" });
    expect(rt.harness.sessions.get({ companyId: company, userId: "crunch-manager", sessionId: "imessage:support-thread" }))
      .toEqual([{ role: "user", content: text }, { role: "assistant", content: out.reply }]);
  });
});

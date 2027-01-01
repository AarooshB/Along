import { afterEach, describe, expect, it, vi } from "vitest";
import type { ImessageInbound } from "../src/channels/imessageGateway";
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

function fixture() {
  let seq = 0;
  let now = FIXED_NOW;
  let reading: Understanding | null = null;
  const interpret = vi.fn(async () => reading);
  const llm = new MockLLMClient([say("On Saturday and Sunday we open at 9am."), say("How can I help?")]);
  rt = testRuntime(llm, { clock: () => now, interpreter: { interpret }, memoryAutoConsolidate: false });
  async function send(text: string, acts?: Act[], extra: Partial<ImessageInbound> = {}) {
    reading = acts ? { acts, topic: "tasks" } : null;
    return rt.imessage.handle({ conversationId: "support-thread", messageId: `staff-${++seq}`, sender: alex, text, ...extra });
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

describe("Independent requests in a single staff text", () => {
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

import { afterEach, describe, expect, it } from "vitest";
import type { ImessageInbound } from "../src/channels/imessageGateway";
import { config } from "../src/config";
import { MockLLMClient, callTools, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { testRuntime, type TestRuntime, toolCtx, USERS } from "./helpers";

const ALEX = "+13105550401", MAYA = "+13105550403", IVY = "+13125550203";
let sequence = 0;
let rt: TestRuntime;
afterEach(() => rt?.db.close());
function start(steps: ScriptStep[] = [], wakeWord = "along", deniedTools: string[] = []) {
  const llm = new MockLLMClient(steps);
  rt = testRuntime(llm, {
    config: {
      imessage: { ...config.imessage, wakeWord, relay: "instant" },
      business: { ...config.business, enabled: true, email: "mock", companyPolicies: JSON.stringify({ "crunch-tutor": { deniedTools } }) },
    },
  });
  const send = (text: string, extra: Partial<ImessageInbound> = {}) => rt.imessage.handle({
    messageId: String(++sequence), sender: ALEX, text, chatType: "group", conversationId: "staff", ...extra,
  });
  return { llm, send };
}

describe("Along in a shared room", () => {
  it.each(["lol see you then", "we bought movie tickets", "the printer isn't broken", "that task was wild",
    "you did a good job", "is the task done?", "can we leave early?", "we went along the river",
    "meet@along.com is on that email", "he said remind me in 10 minutes to call",
    "what's our pet reimbursement policy?", "what time does the shop next door open?",
    "He broke his wrist playing ball.", "I'm at home. My sink is leaking.", "My car broke on the way.",
    "The printer is broken, ignore that.", "We fixed the leak, never mind.",
    "Can someone remind me at noon to open the door?", "Can somebody create a task for Maya to check chairs?",
    "What's our phone policy?", "What is the Monday policy?", "What's our name policy?", "What is our office hours policy?",
    "I am not working Friday", "we just broke up", "I'm broke", "we are out of time", "spill the tea",
    "all done!", "I finished my shift", "he said the printer is broken", "if the sink is leaking we'll need someone"])(
    "leaves ordinary discussion or an unknown answer alone – %s", async (text) => {
      const { llm, send } = start();
      expect((await send(text)).reply).toBeNull();
      expect(llm.callCount).toBe(0);
      expect(rt.db.prepare("SELECT count(*) AS n FROM outbox").get()).toMatchObject({ n: 0 });
    });

  it("offers a verified answer without a wake word or model call, including hours in the company's timezone", async () => {
    const { send, llm } = start();
    expect((await send("What time do we open on Saturday?")).reply).toMatch(/Sat.*9am/i);
    expect((await send("Does anyone know what our cancellation policy is?")).reply).toMatch(/cancellation/i);
    expect((await send("What's our pricing?")).reply).toContain("$");
    expect((await send("What's our business name?")).reply).toContain("Crunch Tutor");
    expect((await send("Anyone know what time we open on Saturday?")).reply).toMatch(/Sat.*9am/i);
    expect((await send("What is the cancellation policy?")).reply).toMatch(/cancellation/i);
    expect(llm.callCount).toBe(0);
  });

  it("a tagged shift question goes to one teammate, then only to the requester when answered", async () => {
    const { send, llm } = start();
    const msg = "ask Maya if she can cover my shift on Friday";
    expect((await send(msg)).reply).toBeNull();
    const question = await send("@Along, " + msg);
    expect(question.reply).toMatch(/Maya.*privately.*unchanged/i);
    expect(question.outbound).toEqual([{ toPhone: MAYA, text: expect.stringMatching(/Alex asks:.*cover my shift on Fri Nov 20/i) }]);
    const duplicate = await send("@Along, " + msg);
    expect(duplicate.outbound ?? []).toHaveLength(0);
    expect(duplicate.reply).not.toMatch(/already asked|no answer/i);
    expect((await send("yes", { sender: MAYA })).reply).toBeNull();
    const yes = await send("yeah I can do it", { sender: MAYA, conversationId: "maya", chatType: "dm" });
    expect(yes.outbound).toEqual([{ toPhone: ALEX, text: expect.stringMatching(/Maya said yes.*cover my shift/i) }]);
    expect(rt.db.prepare("SELECT id FROM schedule_drafts").all()).toHaveLength(0);
    expect(rt.db.prepare("SELECT * FROM approved_time_off").all()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it("a group request cannot ask for private approvals, forward a reason or guess an ambiguous date", async () => {
    const { send, llm } = start();
    for (const text of ["ask Maya if she can", "tell Maya yes", "ask Maya if she can cover Friday or Monday",
      "ask Maya if she can cover Friday because I have a medical appointment", "ask the manager if I can take Friday off"]) {
      const out = await send("@Along " + text);
      expect(out.outbound ?? []).toHaveLength(0);
      expect(out.reply).toMatch(/DM me/i);
      expect(out.reply).not.toMatch(/medical|appointment|answered/i);
    }
    expect(llm.callCount).toBe(0);
    expect(rt.db.prepare("SELECT * FROM person_requests").all()).toHaveLength(0);
  });

  it("recognizes a typed mention anywhere and a configurable name, including punctuation", async () => {
    const { llm, send } = start([say("Yep."), say("Here!")], "Orbit");
    expect((await send("Can you help, @Orbit?")).reply).toBe("Yep.");
    expect((await send("hey Orbit, are you there?")).reply).toBe("Here!");
    expect(llm.requests[0].messages.at(-1)?.content).not.toContain("@Orbit");
    expect(llm.requests[1].messages.at(-1)?.content).toBe("are you there?");
  });

  it("responds to an untagged task request but never offers management tools, even on the owner's first turn", async () => {
    const { llm, send } = start([
      callTools(["create_ticket", { title: "Check chairs", assignee: "Alex" }]), say("Created #1."),
    ]);
    const out = await send("Please create a task for Alex to check chairs");
    expect(out.turn?.toolResults).toMatchObject([{ ok: true, tool: "create_ticket" }]);
    expect(llm.requests[0].messages[0].content).toContain("GROUP");
    expect(llm.requests.flatMap((r) => (r.tools ?? []).map((t) => t.name)).filter((name) =>
      /email|file|document|message_person|generate_schedule|update_company_profile/.test(name))).toEqual([]);
  });

  it.each(["Please create a task for Maya to check chairs tomorrow one hour before opening",
    "@Along assign a task to Maya to check chairs Friday after 2pm"])(
    "keeps a task deadline out of the requester's availability – %s", async (text) => {
      const { send } = start([callTools(["create_ticket", { title: "Check chairs", assignee: "Maya" }]), say("Saved.")]);
      const out = await send(text);
      expect(out.staffText).toBeUndefined();
      expect(out.reply).not.toMatch(/manager can review|next schedule|availability/i);
      expect(out.turn?.toolResults).toMatchObject([{ ok: true, tool: "create_ticket" }]);
      expect(rt.db.prepare("SELECT * FROM staff_texts").all()).toHaveLength(0);
    });

  it.each(["Please create a task for Maya to check chairs without notifying her",
    "@Along assign task #1 to Maya, no notification", "Along create a task for Maya to order cups, never mind"])(
    "leaves a withdrawn assignment alone – %s", async (text) => {
      const { send, llm } = start();
      const result = await send(text);
      expect(result.reply).toMatch(/unchanged/);
      expect(result.outbound ?? []).toHaveLength(0);
      expect(llm.callCount).toBe(0);
    });

  it("never substitutes a new task for a request to assign an existing task number", async () => {
    const { send, llm } = start([
      callTools(["create_ticket", { title: "Check chairs", assignee: "Maya" }]), say("Which task?"),
    ]);
    const result = await send("Assign task #1 to Maya to check chairs");
    expect(result.outbound ?? []).toHaveLength(0);
    expect(result.turn?.toolResults.some((t) => t.ok)).toBe(false);
    expect(llm.requests[0].tools?.map((t) => t.name)).not.toContain("create_ticket");
  });

  it("DMs the assignee once for a saved group task and never forwards adjacent chat or model text", async () => {
    const create = callTools(["create_ticket", { title: "Check chairs", assignee: "Maya" }]);
    const { send } = start([create, say("Private note about Sam"), create, say("Saved."), callTools(["update_ticket", {
      ticketId: 1, assignee: "Jordan",
    }]), say("Changed.")]);
    const text = "Please create a task for Maya to check chairs";
    const out = await send(text);
    expect(out.outbound).toEqual([{ toPhone: MAYA, text: "Alex gave you a task: #1 Check chairs." }]);
    expect((await send(text)).outbound ?? []).toHaveLength(0);
    const changed = await send("@Along reassign task #1 to Jordan");
    expect(changed.outbound).toEqual([{ toPhone: "+13105550404", text: "Alex gave you a task: #1 Check chairs." }]);
  });

  it("respects a company's profile and messaging restrictions for direct group answers and task notifications", async () => {
    const { send, llm } = start([callTools(["create_ticket", { title: "Check chairs", assignee: "Maya" }]), say("Saved.")],
      "along", ["message_person", "get_company_profile"]);
    expect((await send("What's our pricing?")).reply).toBeNull();
    expect(llm.callCount).toBe(0);
    const out = await send("Please create a task for Maya to check chairs");
    expect(out.turn?.toolResults[0]).toMatchObject({ ok: true });
    expect(out.outbound ?? []).toHaveLength(0);
    expect(llm.requests[0].messages[0].content).not.toContain("Individual tutoring");
  });

  it("blocks guessed unoffered tools in a group and can't be talked into a private side effect", async () => {
    const { send } = start([
      callTools(["message_person", { to: "Maya", message: "the keys are here" }],
        ["update_company_profile", { businessName: "New Name" }]), say("Ask me in a DM."),
    ]);
    const out = await send("Along, look at this note about the keys and New Name");
    expect(out.outbound ?? []).toHaveLength(0);
    expect(out.turn?.toolResults.filter((t) => t.ok)).toEqual([]);
    expect(rt.db.prepare("SELECT count(*) AS n FROM pending_relays").get()).toMatchObject({ n: 0 });
  });

  it("never shows a private task or a task from another group, even to the manager in public", async () => {
    const { llm, send } = start([
      callTools(["create_ticket", { title: "Repair projector", assignee: "Alex" }]), say("Created #2."),
      callTools(["list_tickets", {}]), say("Projector."),
      callTools(["list_tickets", {}]), say("Nothing here."),
      callTools(["update_ticket", { ticketId: 1, status: "done" }]), say("I can't see that task."),
    ]);
    const actor = await toolCtx(rt, USERS.crunchManager);
    const privateTask = await rt.registry.execute("create_ticket", { title: "Confidential salary review", assignee: "Alex" }, actor);
    expect(privateTask.ok).toBe(true);
    await send("Along, create a task for Alex to repair projector");
    const same = await send("Along, list the tasks here");
    expect(JSON.stringify(same.turn?.toolResults)).toContain("Repair projector");
    const other = await send("Along, list the tasks here", { conversationId: "lobby" });
    expect(JSON.stringify(other.turn?.toolResults)).not.toContain("Repair projector");
    const change = await send("Along, mark task #1 done");
    expect(change.turn?.toolResults[0]?.ok).toBe(false);
    expect(JSON.stringify(llm.requests)).not.toContain("Confidential salary review");
  });

  it("does not show, cancel or enumerate a person's private reminders in a group", async () => {
    const { send } = start();
    await send("remind me at 4 to discuss compensation", { chatType: "dm", conversationId: "private" });
    const group = await send("Remind us at 4 to close up");
    expect(group.reply).toMatch(/this group/);
    const list = await send("Along, show my reminders");
    expect(list.reply).toContain("close up");
    expect(list.reply).not.toContain("compensation");
    const attempt = await send("Along, cancel reminder 1");
    expect(attempt.reply).not.toMatch(/compensation|cancelled/i);
    expect(rt.db.prepare("SELECT status FROM outbox WHERE id = 1").get()).toEqual({ status: "scheduled" });
    expect((await send("Along, show my reminders", { conversationId: "lobby" })).reply).not.toContain("close up");
  });

  it("keeps a provider room in one business and never answers a mapped sender from a different tenant there", async () => {
    const { send, llm } = start([say("Hi!")]);
    await send("morning", { sender: MAYA });
    const wrong = await send("Along, hello", { sender: IVY });
    expect(wrong.reply).toBeNull();
    expect(llm.callCount).toBe(0);
  });
});

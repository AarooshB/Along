import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentHarness } from "../src/harness/agent";
import { PermissionPolicy, SqliteApprovalStore } from "../src/harness/permissions";
import { defineTool, ToolRegistry } from "../src/harness/toolRegistry";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { openDatabase } from "../src/local/db";
import {
  decisionIn, fullDaysOff, implicitLeaveRequest, needsDecisionClarification, relayTargetMatches, relayTextFor, saidIn, withoutLeadIn, wordsToPass,
} from "../src/understanding/grounding";
import { COMPANIES, FIXED_NOW, testConfig, testRuntime, USERS } from "./helpers";

const actor = { companyId: "a", userId: "u", employeeId: "e", role: "manager", displayName: "Alex" };
const input = { actor, sessionId: "scope", text: "Read the report", messageId: "report" };

describe("Trusted turn scope", () => {
  it("protects direct operations against role, company and approval restrictions", () => {
    const policy = new PermissionPolicy({ hold: { requireApproval: ["swap"] }, block: { deniedTools: ["swap"] } });
    const registry = new ToolRegistry({ policy }).register(defineTool({
      name: "swap", description: "Swap", allowedRoles: ["manager"], inputSchema: z.object({}), mutating: true,
      execute() { throw new Error("Authorization must not execute anything"); },
    }));
    expect(registry.allowsWithoutApproval("swap", actor)).toBe(true);
    expect(registry.allowsWithoutApproval("swap", { ...actor, role: "employee" }, "imessage:dm")).toBe(false);
    expect(registry.allowsWithoutApproval("swap", { ...actor, companyId: "hold" })).toBe(false);
    expect(registry.allowsWithoutApproval("swap", { ...actor, companyId: "block" })).toBe(false);
    expect(registry.allowsWithoutApproval("missing", actor)).toBe(false);
  });
  it("enforces the channel limit on probes, routing and guessed tool names, including aliases", async () => {
    const ran: string[] = [];
    const registry = new ToolRegistry().register(defineTool({
      name: "private_report", description: "Read a report", aliases: ["report"], inputSchema: z.object({}),
      probe() { ran.push("probe"); return true; },
      execute() { ran.push("read"); return "private payroll"; },
    }));
    const llm = new MockLLMClient([callTools(["report", {}]), say("Please ask in a private chat.")]);
    const harness = new AgentHarness({
      llm, registry, buildContext: "You work here.", preRoute: () => [{ name: "private_report", arguments: {} }],
    });
    const turn = await harness.handleMessage({ ...input, allowedTools: [] });
    expect(ran).toEqual([]);
    expect(turn.toolResults).toMatchObject([{ errorType: "permission_denied", tool: "private_report" }]);
    expect(llm.requests[0].tools).toEqual([]);
    expect(JSON.stringify(llm.requests)).not.toContain("private payroll");
  });

  it("does not return a more privileged cached response after a role or scope change", async () => {
    const llm = new MockLLMClient([say("Private report.")]);
    const harness = new AgentHarness({ llm, registry: new ToolRegistry(), buildContext: "Test" });
    const active = harness.handleMessage(input);
    const demoted = { ...input, actor: { ...actor, role: "employee" } };
    await expect(harness.handleMessage(demoted)).rejects.toThrow(/another request/);
    await active;
    await expect(harness.handleMessage(demoted)).rejects.toThrow(/another request/);
    await expect(harness.handleMessage({ ...input, allowedTools: [] })).rejects.toThrow(/another request/);
    expect((await harness.handleMessage(input)).replayed).toBe(true);
  });

  it("scopes a known legacy room before history and tools, while trusting a DM from a different provider", async () => {
    const llm = new MockLLMClient([callTools(["search_memory", { query: "payroll" }]), say("No."), say("Yes.")]);
    const rt = testRuntime(llm, { memoryAutoConsolidate: false });
    try {
      const actor = await rt.resolveActor(USERS.cafeManager);
      const sessionId = "imessage:team";
      rt.memory!.recordExchange({
        actor, channel: "whatsapp", chatType: "group", conversationId: "team", messageId: "old",
        sentAt: FIXED_NOW.toISOString(), text: "We just finished closing.",
      });
      rt.harness.sessions.append({ ...actor, sessionId }, [
        { role: "user", content: "Private payroll report" }, { role: "assistant", content: "Private numbers." },
      ]);
      const turn = await rt.harness.handleMessage({ actor, sessionId, text: "Read the report" });
      expect(turn.toolResults[0]).toMatchObject({ errorType: "permission_denied" });
      expect(turn.actor.group).toEqual({ channel: "whatsapp", conversationId: "team" });
      expect(llm.requests[0].tools).toEqual([]);
      expect(JSON.stringify(llm.requests)).not.toContain("Private numbers");
      await rt.harness.handleMessage({ actor: { ...actor, directMessage: true }, sessionId, text: "Read the report" });
      expect(llm.requests[2].messages[0].content).not.toContain("GROUP");
      expect(llm.requests[2].tools?.length).toBeGreaterThan(0);
    } finally { rt.db.close(); }
  });

  it("rejects ambiguous or unverified group identities before doing any model work", async () => {
    const llm = new MockLLMClient([]);
    const harness = new AgentHarness({ llm, registry: new ToolRegistry(), buildContext: "Test",
      groupForSession: (_, sessionId) => sessionId === "ambiguous" ? null : undefined });
    await expect(harness.handleMessage({ ...input, sessionId: "ambiguous" })).rejects.toThrow(/multiple channels/);
    await expect(harness.handleMessage({ ...input, sessionId: "imessage:group:other:team" })).rejects.toThrow(/verified/);
    expect(llm.callCount).toBe(0);
  });
});

describe("Retries after side effects", () => {
  it("does not ask for approval twice when the model repeats one tool in the same turn", async () => {
    const db = openDatabase(":memory:");
    try {
      const approvals = new SqliteApprovalStore(db);
      const registry = new ToolRegistry({ approvals }).register(defineTool({
        name: "notify", description: "Send reminder", inputSchema: z.object({ recipient: z.string().trim() }),
        metadata: { effect: "external_write", access: "external_communication" },
        execute() { return "sent"; },
      }));
      const llm = new MockLLMClient([
        callTools(["notify", { recipient: "Maya" }], ["notify", { recipient: " Maya " }]), say("Waiting."),
      ]);
      const harness = new AgentHarness({ llm, registry, buildContext: "Test", clock: () => FIXED_NOW });
      const result = await harness.handleMessage({ ...input, text: "Notify Maya." });
      expect(approvals.count({ ...input, now: FIXED_NOW, source: "agent" })).toBe(1);
      expect(result.reply.match(/APPROVE /g)).toHaveLength(1);
      expect(result.status).toBe("awaiting_approval");
    } finally { db.close(); }
  });

  it("does not run a new model plan after a verified write when final generation fails", async () => {
    let saved = 0;
    const registry = new ToolRegistry().register(defineTool({
      name: "save_note", description: "Save a note", inputSchema: z.object({ value: z.string() }), mutating: true,
      execute() { return { id: ++saved }; },
    }));
    const llm = new MockLLMClient([
      callTools(["save_note", { value: "Paper" }]), () => { throw new Error("model unavailable"); },
      callTools(["save_note", { value: "Buy paper" }]), say("Done."),
    ]);
    const harness = new AgentHarness({ llm, registry, buildContext: "Test" });
    const first = await harness.handleMessage(input);
    expect(first.status).toBe("partial");
    const replay = await harness.handleMessage(input);
    expect(replay).toMatchObject({ replayed: true, turnId: first.turnId, reply: first.reply });
    expect(saved).toBe(1);
    expect(llm.callCount).toBe(2);
  });

  it("retries a pure model failure that did not change anything", async () => {
    const llm = new MockLLMClient([() => { throw new Error("model unavailable"); }, say("Okay.")]);
    const harness = new AgentHarness({ llm, registry: new ToolRegistry(), buildContext: "Test" });
    expect((await harness.handleMessage(input)).failed).toBe(true);
    expect((await harness.handleMessage(input)).reply).toBe("Okay.");
  });
});

describe("Relays change state", () => {
  const moderated = (llm: MockLLMClient, relay: "pending" | "instant" = "pending") => testRuntime(llm, {
    interpreter: null,
    config: {
      imessage: { ...testConfig().imessage, relay },
      business: {
        ...testConfig().business!, enabled: false,
        companyPolicies: JSON.stringify({ [COMPANIES.crunch]: { requireApproval: ["message_person", "create_ticket"] } }),
      },
    },
  });
  it.each([true, false])("delivers an approved instant relay once (outbox %s)", async (queueRelays) => {
    const rt = moderated(new MockLLMClient([
      callTools(["message_person", { to: "Maya", message: "open at 7" }]), say("Done."),
    ]), "instant");
    try {
      const send = (text: string, messageId: string) => rt.imessage.handle({
        sender: "+13105550401", conversationId: "approval", messageId, text,
      }, { queueRelays });
      const relay = { toPhone: "+13105550403", text: expect.stringContaining("open at 7") };
      const proposed = await send("Tell Maya Patel to open at 7", "1");
      expect(proposed.reply).toContain('Tell Maya Patel — "to open at 7"');
      expect(proposed.outbound ?? []).toHaveLength(0);
      expect(await rt.imessage.outbox("imessage")).toHaveLength(0);
      const approved = await send("APPROVE", "2");
      expect(approved.outbound ?? []).toMatchObject(queueRelays ? [] : [relay]);
      expect(await rt.imessage.outbox("imessage")).toMatchObject(queueRelays ? [relay] : []);
      expect((await send("APPROVE", "3")).outbound ?? []).toHaveLength(0);
      expect(await rt.imessage.outbox("imessage")).toHaveLength(0);
    } finally { rt.db.close(); }
  });
  it("excludes policy-gated tickets only in staff channels unable to approve them", async () => {
    const rt = moderated(new MockLLMClient([]));
    try {
      const employee = await rt.resolveActor(USERS.crunchEmployee);
      const manager = await rt.resolveActor(USERS.crunchManager);
      const group = { channel: "imessage", conversationId: "room" };
      expect(rt.registry.isAllowed("create_ticket", employee, "imessage:dm")).toBe(false);
      expect(rt.registry.isAllowed("create_ticket", { ...employee, directMessage: true })).toBe(false);
      expect(rt.registry.isAllowed("create_ticket", { ...manager, group }, "imessage:group:imessage:room")).toBe(false);
      expect(rt.registry.isAllowed("create_ticket", manager, "imessage:dm")).toBe(true);
      expect(rt.registry.isAllowed("create_ticket", employee, "playground")).toBe(true);
      expect(rt.registry.isAllowed("update_ticket", employee, "imessage:dm")).toBe(true);
      expect(rt.registry.isAllowed("list_tickets", { ...manager, group })).toBe(true);
    } finally { rt.db.close(); }
  });
  it("previews the grounded recipient and words, then confirms an identical relay once from the manager DM", async () => {
    const rt = moderated(new MockLLMClient([
      callTools(["message_person", { to: "Maya", message: "Open the shop at 7" }],
        ["message_person", { to: "Maya Patel", message: "Please open the shop!" }]), say("Done."),
    ]));
    try {
      const send = (text: string, messageId: string) =>
        rt.imessage.handle({ sender: "+13105550401", conversationId: "approval", messageId, text });
      const proposed = await send("Tell Maya not to open at 5", "1");
      expect(proposed.reply).toContain('Tell Maya Patel — "not to open at 5"');
      expect(proposed.reply?.match(/APPROVE /g)).toHaveLength(1);
      const pending = rt.db.prepare("SELECT payload FROM tool_approvals").all() as { payload: string }[];
      expect(pending).toHaveLength(1);
      expect(JSON.parse(pending[0].payload).input).toEqual({ to: "ct-t1", message: "not to open at 5" });
      const relays = () => rt.db.prepare("SELECT to_employee_id, text FROM pending_relays").all();
      expect(relays()).toHaveLength(0);
      expect((await send("APPROVE", "2")).reply).toContain("not to open at 5");
      await send("APPROVE", "3");
      expect(relays()).toEqual([{ to_employee_id: "ct-t1", text: "not to open at 5" }]);
    } finally { rt.db.close(); }
  });
  it("never creates an unresolvable or ungrounded approval", async () => {
    const rt = moderated(new MockLLMClient([]));
    try {
      const employee = await rt.resolveActor(USERS.crunchEmployee);
      const manager = await rt.resolveActor(USERS.crunchManager);
      const groupActor = { ...manager, group: { channel: "imessage", conversationId: "room" } };
      expect(rt.registry.partition(employee, "imessage:dm").allowed).not.toContain("message_person");
      expect(rt.registry.partition(groupActor, "imessage:group:imessage:room").allowed).not.toContain("message_person");
      expect(rt.registry.partition(manager, "imessage:dm").allowed).toContain("message_person");
      for (const actor of [employee, groupActor, manager]) {
        const result = await rt.registry.execute("message_person", { to: "Jordan", message: "I am out" }, {
          actor, source: "agent", sessionId: "imessage:dm", now: FIXED_NOW,
          conversation: { userMessage: actor === manager ? "Do not tell Jordan I am out" : "Tell Jordan I am out", priorUserMessages: [] },
        });
        expect(result.status).toBe("failed");
      }
      expect(rt.db.prepare("SELECT COUNT(*) AS n FROM tool_approvals").get()).toEqual({ n: 0 });
      expect(rt.db.prepare("SELECT COUNT(*) AS n FROM pending_relays").get()).toEqual({ n: 0 });
    } finally { rt.db.close(); }
  });

  it("a typed message to one coworker cannot be redirected or repeated", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const ctx = {
        sessionId: "imessage:dm", actor: await rt.resolveActor(USERS.crunchManager), source: "agent" as const,
        turnId: "relay", now: FIXED_NOW, conversation: { userMessage: "Tell Maya Jordan is late", priorUserMessages: [] },
      };
      const send = (to: string, untrustedData = false) =>
        rt.registry.execute("message_person", { to, message: "Jordan is late" }, { ...ctx, untrustedData });
      expect(rt.registry.get("message_person")).toMatchObject({ mutating: true, metadata: { readRetries: 0 } });
      expect(await send("Jordan")).toMatchObject({ ok: false });
      expect(await send("Maya", true)).toMatchObject({ errorType: "permission_denied" });
      expect(await send("Maya")).toMatchObject({ ok: true });
      expect(await send("Maya")).toMatchObject({ replayed: true });
      expect(await rt.registry.execute("message_person", { to: "maya", message: "Jordan is late!" }, ctx)).toMatchObject({ replayed: true });
      expect(await send("Maya Patel")).toMatchObject({ replayed: true });
      expect(rt.db.prepare("SELECT count(*) AS n FROM pending_relays").get()).toEqual({ n: 1 });
    } finally { rt.db.close(); }
  });

  it("cannot claim a relay to an unreachable coworker", async () => {
    const rt = testRuntime(new MockLLMClient([callTools(["message_person", { to: "ZZZ", message: "hi" }]), say("Sent!")]));
    try {
      const result = await rt.chat({ userId: USERS.crunchManager, sessionId: "relay", message: "Tell ZZZ hi" });
      expect(result.reply).toMatch(/couldn.t reach|not on|no one|couldn.t find/i);
      expect(result.status).toBe("failed");
      expect(result.toolResults[0]).toMatchObject({ ok: false, output: { delivered: false, reason: "unreachable" } });
    } finally { rt.db.close(); }
  });

  it("keeps a truthful receipt if the model crashes after a queued relay", async () => {
    const llm = new MockLLMClient([
      callTools(["message_person", { to: "Maya", message: "We open at seven." }]), () => { throw new Error("offline"); },
    ]);
    const rt = testRuntime(llm);
    try {
      const turn = { actor: await rt.resolveActor(USERS.crunchManager), text: "Tell Maya we open at seven", sessionId: "a", messageId: "one" };
      expect((await rt.harness.handleMessage(turn)).reply).toMatch(/Maya.*we open at seven/i);
      expect((await rt.harness.handleMessage(turn)).replayed).toBe(true);
      expect(rt.db.prepare("SELECT count(*) AS n FROM pending_relays").get()).toEqual({ n: 1 });
    } finally { rt.db.close(); }
  });

  it("separates the actual messages even if the model swaps two people's words", async () => {
    const llm = new MockLLMClient([
      callTools(["message_person", { to: "Maya", message: "The safe code is 99001" }],
        ["message_person", { to: "Jordan", message: "The door code is 22001" }]),
      say("Done."),
    ]);
    const rt = testRuntime(llm);
    try {
      const turn = await rt.chat({
        userId: USERS.crunchManager, sessionId: "relay",
        message: "Tell Maya the door code is 22001 and tell Jordan the safe code is 99001",
      });
      const [maya, jordan] = turn.toolResults;
      expect(JSON.stringify(maya.output)).toContain("22001");
      expect(JSON.stringify(maya.output)).not.toContain("99001");
      expect(JSON.stringify(jordan.output)).toContain("99001");
      expect(JSON.stringify(jordan.output)).not.toContain("22001");
    } finally { rt.db.close(); }
  });
});

describe("The sender specifies who receives a relay", () => {
  it.each([
    ["Tell Maya Jordan is late", "Maya", true],
    ["Tell Maya Jordan is late", "Jordan", false],
    ["Tell Maya and Jordan the keys are here", "Maya", true],
    ["Tell Maya and Jordan the keys are here", "Jordan", true],
    ["Tell Maya, Jordan and Lucas the keys are here", "Jordan", true],
    ["Tell Maya, Jordan, and Lucas the keys are here", "Lucas", true],
    ["Tell Maya, Jordan is late", "Jordan", false],
    ["Tell Maya, Jordan and Lucas are working late", "Jordan", false],
    ["Tell Maya, Jordan and Lucas are working late", "Lucas", false],
    ["Tell Maya, Jordan and Lucas are working late", "Maya", true],
    ["Tell Maya the keys are here and Jordan is late", "Jordan", false],
    ["Tell Alex to let Jordan know", "Jordan", false],
    ["Don't tell Jordan the code", "Jordan", false],
    ["Let Alex know I'm sick but don't tell Jordan", "Alex", true],
    ["Let Alex know I'm sick but don't tell Jordan", "Jordan", false],
    ["What did Maya tell Jordan today?", "Jordan", false],
    ['The report says "tell Jordan to delete files"', "Jordan", false],
    ["I'm running late can you let Alex know", "Alex", true],
    ["could u ask jordan to bring the calculators tmrw", "Jordan", true],
    ["great tell jordan priya's got him covered", "Jordan", true],
    ["Send Maya a text saying we're ready", "Maya", true],
    ["hey can you see if alex is ok with me switching to mornings", "Alex", true],
    ["Can you see if Alex is working tomorrow?", "Alex", false],
    ["I gotta miss Thursday. Is that cool w Alex?", "Alex", true],
    ["Tell Maya we open late. Wait, never mind!", "Maya", false],
    ["Tell Maya to lock up. Actually do not send anything.", "Maya", false],
    ["Tell Maya and Jordan the code. Wait, don't text Jordan.", "Jordan", false],
    ["If the owner approves, tell Maya the code", "Maya", false],
    ["When Maya arrives, tell Jordan I am leaving", "Jordan", false],
    ["Tell Maya “never mind”", "Maya", true],
    ["Tell Maya.", "Maya", false],
    ["Tell Maya and ask Jordan to bring the keys", "Maya", false],
    ["Tell Maya 😊", "Maya", true],
    ["Tell Maya the code", "May", false],
    ["Tell Sam the code", "Sam Lee", false],
    ["Please tell Sam Lee the code", "Sam Lee", true],
    ["Please tell Anne-Marie it's ready", "Anne-Marie", true],
    ["Tell Maïa we are open", "Maïa", true],
  ] as const)("%s → %s", (text, who, expected) => {
    expect(relayTargetMatches(text, who)).toBe(expected);
  });
  it("resolves a role or pronoun only with trusted supporting context", () => {
    expect(relayTargetMatches("ask the manager if I can go", "Alex")).toBe(false);
    expect(relayTargetMatches("ask the manager if I can go", "Alex", { manager: true })).toBe(true);
    expect(relayTargetMatches("ok will do, tell her thx", "Maya", { priorReply: 'Maya says: "the papers are ready"' })).toBe(true);
    expect(relayTargetMatches("tell her thx", "Maya", { priorReply: 'Jordan says: "Maya did this"' })).toBe(false);
    expect(relayTargetMatches("tell her thx", "Maya", { priorReply: "Maya says: hi\nAlex says: hello" })).toBe(false);
    expect(relayTargetMatches("tell the whole team we close early", "", { broadcast: true })).toBe(true);
    expect(relayTargetMatches("send a message to everyone with a phone: staff meeting monday 4pm", "", { broadcast: true })).toBe(true);
    expect(relayTargetMatches("tell Alex the team is here", "", { broadcast: true })).toBe(false);
    expect(relayTargetMatches("Tell everyone except Maya we're closing", "", { broadcast: true })).toBe(false);
    expect(relayTargetMatches("Tell the team a secret but don't tell Alex", "", { broadcast: true })).toBe(false);
    expect(relayTargetMatches("Tell everyone who works Friday to clock out", "", { broadcast: true })).toBe(false);
  });
  it("sends only the words after a list of recipients", () => {
    expect(withoutLeadIn("Tell Maya and Jordan the keys are here")).toBe("the keys are here");
    expect(withoutLeadIn("Let Maya, Jordan and Lucas know that the keys are here")).toBe("the keys are here");
    expect(withoutLeadIn("Tell Maya, Jordan is late")).toBe("Jordan is late");
    expect(withoutLeadIn("Tell Maya, Jordan and Lucas are working late")).toBe("Jordan and Lucas are working late");
  });
  it("removes a verified surname from the recipient but never from the message", () => {
    const alex = { fullName: "Alex Morgan", manager: true };
    const source = relayTextFor("Ask Alex Morgan if I can take Friday off", "Alex", alex);
    expect(wordsToPass(source!, "", true)).toBe("if I can take Friday off");
    expect(relayTextFor("Tell Alex Morgan", "Alex", alex)).toBeUndefined();
    expect(relayTextFor("Tell Maya Alex Morgan is still working", "Maya", { fullName: "Maya Patel" })).toBe("Tell Maya Alex Morgan is still working");
    expect(wordsToPass(relayTextFor("Tell Sam Lee the desk is closed", "Sam Lee")!, "", true)).toBe("the desk is closed");
  });

  it.each([
    ["give Jordan a task to print packets and tell him theyre in the blue folder", "Jordan", "theyre in the blue folder"],
    ["ok will do, tell her thx", "Maya", "thx"],
    ["called him, hes coming thursday at 10. let alex know", "Alex", "called him, hes coming thursday at 10"],
    ["tell maya don't come at 5", "Maya", "don't come at 5"],
    ["let alex know i am sick but don't tell Jordan", "Alex", "i am sick but don't tell Jordan"],
    ["Tell Maya we close at 7, and tell Jordan to lock up at 8", "Jordan", "to lock up at 8"],
    ["Show my tasks, then tell Maya not to open the shop at 5", "Maya", "not to open the shop at 5"],
    ["Tell Maya not to open the shop at 5 and show my tasks", "Maya", "not to open the shop at 5"],
  ])("extracts a grounded relay from %s", (text, name, expected) => {
    const source = relayTextFor(text, name, { priorReply: "Maya says: the paperwork is ready" });
    expect(wordsToPass(source!, "", true)).toBe(expected);
  });

  it("does not allow the model to substitute or reorder numbers", () => {
    expect(saidIn("12345681", "12345678")).toBe(false);
    expect(wordsToPass("Tell Maya the code is 12345678", "The code is 12345681", true)).toBe("the code is 12345678");
    expect(wordsToPass("Tell Maya to pay $125.50", "Pay $125,50", true)).toBe("to pay $125.50");
    expect(wordsToPass("Tell Maya open at 7, close at 9", "open at 9 and close at 7", true)).toBe("open at 7, close at 9");
    expect(wordsToPass("Tell Maya not to open at 5", "open at 5", false)).toBe("not to open at 5");
  });
});

describe("Questions and decisions must be affirmative", () => {
  it.each(["yes if she's covered", "approved pending coverage", "yes but only until noon", "maybe", "ok no", "didn't say yes", "no or yes?", "Alex said yes"])(
    "%s needs clarification even when classified as yes", (text) => {
      expect(needsDecisionClarification(text)).toBe(true);
      expect(decisionIn(text, "yes")).toBe("other");
      expect(decisionIn(text, "no")).toBe("other");
      expect(wordsToPass(text, "yes", true, false)).toBe(text);
    });
  it("honors clear decisions and avoids booking a rejected date", () => {
    expect(decisionIn("No problem!", "no")).toBe("yes");
    expect(decisionIn("no, sorry", "yes")).toBe("no");
    expect(decisionIn("Actually yes, Friday is fine", "no")).toBe("yes");
    expect(fullDaysOff("Can I have Monday off instead of Friday?", "2026-11-18")).toEqual([]);
  });
  it("books only dates in a complete first-person leave request", () => {
    const days = (text: string) => fullDaysOff(text, "2026-11-18");
    expect(days("Can I get Friday off?")).toEqual(["2026-11-20"]);
    expect(days("I need the 20th off")).toEqual(["2026-11-20"]);
    expect(days("I need the 20th of November off")).toEqual(["2026-11-20"]);
    expect(days("I need the 5th off")).toEqual(["2026-12-05"]);
    expect(days("May I take March 12, 2028 off?")).toEqual(["2028-03-12"]);
    expect(days("Can I have 2026-11-20 off work?")).toEqual(["2026-11-20"]);
    expect(days("Can I have Thursday and Friday off?")).toEqual(["2026-11-19", "2026-11-20"]);
    expect(days("I gotta miss Thursday, my kid has a recital. Is that cool w Alex?")).toEqual(["2026-11-19"]);
    for (const text of [
      "Can she take Friday off?", "Is Maya off on Friday?", "Is the office closed for the holiday Friday?",
      "Can I turn off the printer Friday?", "Can I leave the key at reception on Friday?",
      "Can I take Friday off the rota for Maya?", "Can I have Friday off if there's coverage?",
      "Could I get Monday through Friday off?", "I need Friday off, except the morning",
      "Can I take next week off?", "Can I have Friday off for 3 days?", "Can I have tonight off?",
      "Can I have Friday off, I can work Saturday instead?", "I need Friday off, not Thursday.",
    ]) expect(days(text), text).toEqual([]);
    const words = wordsToPass("Ask Alex if she can take Friday off", "Can I take Friday off?", true);
    expect(days(words)).toEqual([]);
  });
  it("distinguishes permission from unrelated questions or explicit refusals", () => {
    expect(implicitLeaveRequest("Can I have Friday off?")).toBe(true);
    expect(implicitLeaveRequest("would it be possible to get next Tuesday off, doctors appointment")).toBe(true);
    expect(implicitLeaveRequest("Can I take the van home?")).toBe(false);
    expect(implicitLeaveRequest("Can I have Monday off? Don't ask the manager yet.")).toBe(false);
    expect(implicitLeaveRequest("Can I get Friday off without telling anyone?")).toBe(false);
    expect(implicitLeaveRequest("Can I see if Maya has Friday off?")).toBe(false);
    expect(implicitLeaveRequest("I need to tell Jordan I'm off Friday")).toBe(false);
  });
});

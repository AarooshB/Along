import { afterEach, describe, expect, it, vi } from "vitest";
import { createContextBuilder } from "../src/context/contextBuilder";
import { budgetContext, payloadBytes, shapeHistory, systemContentLimit } from "../src/harness/contextBudget";
import { isSimpleAcknowledgement } from "../src/harness/toolSelection";
import type { ChatMessage } from "../src/harness/types";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import { ModelInterpreter } from "../src/understanding/interpret";
import type { InterpretInput } from "../src/understanding/types";
import { FIXED_NOW, testRuntime, type TestRuntime, USERS } from "./helpers";

const reading = (text: string): InterpretInput => ({
  text, sender: { name: "Morgan", level: "staff" }, managers: ["Kai"], team: ["Morgan", "Kai", "Kai"],
  recent: [], waitingForSender: [], askedBySender: [], tasks: [],
});
const other = { intent: "other", person: "", text: "", answer: "none", task: "", change: "none", due: "" };

describe("Self-contained read requests", () => {
  it("answers short greetings and thanks without model calls, leaving decisions and longer messages untouched", async () => {
    const llm = new MockLLMClient([]);
    const rt = testRuntime(llm, { interpreter: new ModelInterpreter(llm) });
    try {
      for (const text of ["Yo", "sup!", "hiya", "thx", "Ty 👍", "ok"]) {
        const result = await rt.imessage.handle({ sender: "+13105550403", conversationId: "hello", messageId: text, text });
        expect(result.reply?.trim()).toBeTruthy();
        expect(result.route).toBe("understood");
      }
      expect(llm.callCount).toBe(0);
      for (const text of ["yes", "no", "no thanks", "ty, tell Maya the code", "hiya what are our hours?", "supplies"]) {
        expect(isSimpleAcknowledgement(text)).toBe(false);
      }
    } finally { rt.db.close(); }
  });
  it.each([
    [" Show me my open tasks! ", "list_tasks", "tasks"],
    ["What's on my plate?", "list_tasks", "tasks"],
    ["What’s on my list?", "list_tasks", "tasks"],
    ["Any replies?", "check_messages", "chat"],
    ["Please check my messages.", "check_messages", "chat"],
    ["Do I work Saturday?", "other", "schedule"],
    ["Who's on today?", "other", "schedule"],
    ["What time do we close tomorrow?", "other", "company"],
    ["What is the business name?", "other", "company"],
  ])("%s skips the classifier and preserves the original words", async (text, intent, topic) => {
    const llm = new MockLLMClient([]);
    const result = await new ModelInterpreter(llm).interpret(reading(text));
    expect(result).toMatchObject({ topic, acts: [{ intent, text, change: "none", answer: "none" }] });
    expect(llm.callCount).toBe(0);
  });

  it.each([
    "Any messages from Kai?", "Any replies? Let Kai know I'm here.", "Show my tasks due tomorrow",
    'Tell Kai "what time do we open?"', "Am I working Friday or Saturday?", "Actually my schedule changed",
    "What's our company name? Update it to Contoso", "Can I have Friday off?", "Yes", "Check again.",
  ])("%s still uses the interpreter", async (text) => {
    const llm = new MockLLMClient([say(JSON.stringify({ topic: "chat", acts: [other] }))]);
    expect(await new ModelInterpreter(llm).interpret(reading(text))).toEqual({ topic: "chat", acts: [other] });
    expect(llm.callCount).toBe(1);
  });

  it("rejects an oversized plan, deduplicates team choices, and keeps corrections at the end of long inbound messages", async () => {
    const llm = new MockLLMClient([say(JSON.stringify({ topic: "chat", acts: [other, other, other, other] }))]);
    const text = "Preparing the vans. ".repeat(134) + "Actually don't send it.";
    expect(await new ModelInterpreter(llm).interpret(reading(text))).toBeNull();
    expect(llm.requests[0].messages.at(-1)?.content.endsWith(text)).toBe(true);
    expect(llm.requests[0].format).toMatchObject({
      properties: { acts: { items: { properties: { person: { enum: ["", "me", "everyone", "the manager", "Morgan", "Kai", "someone not on the team list"] } } } } },
    });
  });

  it("checks cancellation even without a model call", async () => {
    const interpreter = new ModelInterpreter(new MockLLMClient([]));
    await expect(interpreter.interpret({ ...reading("Any replies?"), signal: AbortSignal.abort() })).rejects.toThrow();
  });
  it("discards even parseable acts from an incomplete or tool-producing classifier", async () => {
    const parsed = say(JSON.stringify({ topic: "chat", acts: [{ ...other, intent: "pass_message", person: "Kai", text: "hello" }] }));
    const model = new MockLLMClient([
      { ...parsed, incomplete: true },
      { ...parsed, toolCalls: [{ id: "surprise", name: "message_person", arguments: {} }] },
    ]);
    const interpreter = new ModelInterpreter(model);
    expect(await interpreter.interpret(reading("Tell Kai hello"))).toBeNull();
    expect(await interpreter.interpret(reading("Tell Kai hello"))).toBeNull();
  });
  it("ignores a classifier response that arrives after cancellation", async () => {
    const cancel = new AbortController();
    const interpreter = new ModelInterpreter(new MockLLMClient([() => {
      cancel.abort();
      return say(JSON.stringify({ topic: "chat", acts: [other] }));
    }]));
    await expect(interpreter.interpret({ ...reading("Check again"), signal: cancel.signal })).rejects.toThrow();
  });
});

describe("Audience and context budgets", () => {
  let rt: TestRuntime;
  afterEach(() => rt?.db.close());
  const openRequests = vi.fn(() => ["Private overtime question"]);
  const settings = {
    sessionId: "imessage:group:whatsapp:team", now: FIXED_NOW, userText: "Which meeting?",
    allowedTools: ["get_company_profile", "get_schedule", "search_memory"], deniedTools: ["generate_schedule"],
  };
  const group = { channel: "whatsapp", conversationId: "team" };

  it("suppresses private requests on the first group message with memory disabled", async () => {
    rt = testRuntime(new MockLLMClient([]));
    const build = createContextBuilder({ companyProfile: rt.services.companyProfile, defaultTimezone: "UTC", openRequests });
    const actor = { ...await rt.resolveActor(USERS.cafeManager), group };
    const context = await build({ ...settings, actor });
    expect(context.info).toMatchObject({ chatType: "group" });
    expect(context.systemPrompt).toContain("staff GROUP chat");
    expect(context.systemPrompt).not.toMatch(/Private overtime|a manager is required/);
    expect(openRequests).not.toHaveBeenCalled();
  });

  it("recovers group visibility for a saved old-format session and refuses private data in an unverified group", async () => {
    rt = testRuntime(new MockLLMClient([]), { memoryAutoConsolidate: false });
    const actor = await rt.resolveActor(USERS.cafeManager);
    const build = createContextBuilder({ companyProfile: rt.services.companyProfile, memory: rt.memory, defaultTimezone: "UTC", openRequests });
    rt.memory!.recordExchange({ actor, chatType: "group", ...group, messageId: "1", sentAt: FIXED_NOW.toISOString(), text: "Marketing meeting" });
    rt.memory!.recordExchange({ actor, chatType: "dm", ...group, conversationId: "private", messageId: "2", sentAt: FIXED_NOW.toISOString(), text: "Private payroll meeting" });
    const old = await build({ ...settings, sessionId: "imessage:team", actor });
    expect(old.systemPrompt).toContain("Marketing meeting");
    expect(old.systemPrompt).not.toMatch(/Private/);
    const unverified = await build({ ...settings, actor });
    expect(unverified.systemPrompt).not.toMatch(/Private|Marketing meeting/);
  });

  it("avoids duplicating private texts while retaining new messages outside session history", async () => {
    const llm = new MockLLMClient([say("Fine.")]);
    rt = testRuntime(llm, { memoryAutoConsolidate: false });
    const actor = await rt.resolveActor(USERS.cafeManager);
    const conversationId = "private";
    const entry = { actor, channel: "imessage", chatType: "dm" as const, conversationId, sentAt: FIXED_NOW.toISOString() };
    rt.memory!.recordExchange({ ...entry, messageId: "1", text: "Did the van arrive?", reply: "Yes, it arrived at six." });
    rt.memory!.recordExchange({ ...entry, messageId: "2", text: "An update outside the session" });
    const sessionId = `imessage:${conversationId}`;
    rt.harness.sessions.append({ ...actor, sessionId }, [
      { role: "user", content: "Did the van arrive?" }, { role: "assistant", content: "Yes, it arrived at six." },
    ]);
    await rt.harness.handleMessage({ actor, sessionId, text: "Remind me where the van arrived." });
    const messages = llm.requests[0].messages.map((m) => m.content).join("\n");
    expect(messages.match(/Did the van arrive\?/g)).toHaveLength(1);
    expect(messages.match(/Yes, it arrived at six\./g)).toHaveLength(1);
    expect(messages).toContain("An update outside the session");
  });

  it("keeps the group notice, tool rules and clock visible when the profile and history are enormous", async () => {
    rt = testRuntime(new MockLLMClient([]), { memoryAutoConsolidate: false });
    const actor = { ...await rt.resolveActor(USERS.cafeManager), group };
    const profile = (await rt.services.companyProfile.getCompanyProfile(rt.serviceContext(actor)))!;
    const build = createContextBuilder({
      companyProfile: { ...rt.services.companyProfile, getCompanyProfile: async () => ({ ...profile, description: "🥐".repeat(5000) }) },
      defaultTimezone: "UTC", memory: rt.memory, openRequests,
    });
    for (let i = 1; i <= 16; i++) rt.memory!.recordExchange({
      actor, chatType: "group", ...group, messageId: String(i), sentAt: FIXED_NOW.toISOString(), text: `Room ${i} ${"α".repeat(250)}`,
    });
    const systemBytes = systemContentLimit(16_384);
    const { systemPrompt, cacheableSystemChars } = await build({ ...settings, actor, systemBytes });
    expect(payloadBytes(systemPrompt)).toBeLessThanOrEqual(systemBytes);
    expect(systemPrompt).toContain("staff GROUP chat");
    expect(systemPrompt).toContain("Profile shortened");
    expect(systemPrompt).not.toContain("🥐");
    expect(systemPrompt).toContain("Only state an action as done");
    expect(systemPrompt).toContain("Current local time");
    expect(systemPrompt).toContain("Room 16");
    expect(systemPrompt.slice(0, cacheableSystemChars)).not.toMatch(/Room 16|Current local time/);
  });
});

describe("History under pressure", () => {
  it("removes old tool arguments and transient instructions without dropping conversational evidence", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "Write the notice" },
      { role: "system", content: "Call tool now" },
      { role: "assistant", content: "", toolCalls: [{ name: "write", id: "1", arguments: { body: "huge".repeat(3000) } }] },
      { role: "tool", toolName: "write", toolCallId: "1", content: "OK" },
      { role: "assistant", content: "Saved as notice #3" },
      { role: "user", content: "Next" }, { role: "assistant", content: "OK" },
      { role: "user", content: "And next" }, { role: "assistant", content: "Done" },
    ];
    const shaped = shapeHistory(history, { omitOldTools: true });
    expect(JSON.stringify(shaped)).not.toMatch(/huge|Call tool/);
    expect(shaped.recent[1].content).toBe("Saved as notice #3");
    expect(JSON.stringify(history)).toContain("huge");
  });

  it("fits complete turns, even with multi-byte text, JSON escaping and huge recent tool observations", () => {
    for (const bytes of [2048, 3000, 5111, 16_384, 24_576]) {
      const long = '€🥐"\\\n'.repeat(2500);
      const result = budgetContext({
        system: { role: "system", content: "Staff" }, bytes,
        user: { role: "user", content: "Is it still there?" },
        history: [
          { role: "user", content: "Which notice?" },
          { role: "assistant", content: "", toolCalls: [{ name: "read", id: "1", arguments: { title: long } }] },
          { role: "tool", toolName: "read", toolCallId: "1", content: long },
          { role: "assistant", content: "Notice #4" },
        ],
        earlier: long, tools: [{ name: "read", description: "Read an item", parameters: {} }], current: [],
      });
      expect(payloadBytes([result.messages, result.tools])).toBeLessThanOrEqual(bytes);
      expect(result.messages.map((m) => m.content)).toContain("Notice #4");
      expect(result.messages.map((m) => m.content)).toContain("Which notice?");
      expect(result.messages.some((m) => m.role === "tool" || m.content.includes("�"))).toBe(false);
    }
  });

  it("keeps the entire request, including a late correction, or asks for a shorter one", () => {
    const content = "€".repeat(3000) + " Do not send it.";
    const input = { system: { role: "system" as const, content: "Staff" }, user: { role: "user" as const, content }, history: [], tools: [], current: [] };
    expect(budgetContext({ ...input, bytes: 24_576 }).messages.at(-1)?.content).toBe(content);
    expect(() => budgetContext({ ...input, bytes: 4_000 })).toThrow(/shorter/);
  });
});

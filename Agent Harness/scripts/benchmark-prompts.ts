/**
 * Offline, deterministic request-size check. Script the model's decisions, use the real
 * staff gateway, SQLite, tools and memory. No API keys, .env, network, model or solver.
 * See docs/prompt-efficiency.md for the baseline command and what this can measure.
 */
import assert from "node:assert/strict";
import type { LLMClient, LLMRequest } from "../server/src/harness/types";
import type { Act, Topic } from "../server/src/understanding/types";
import { payloadBytes } from "../server/src/harness/contextBudget";
import { callTools, say } from "../server/src/llm/mockLlmClient";
import { ModelInterpreter } from "../server/src/understanding/interpret";

process.env.VITEST = "1"; // the test runtime never loads a developer's .env
const { testRuntime, FIXED_NOW, USERS, COMPANIES } = await import("../server/tests/helpers");

const metrics = () => ({ turns: 0, interpreterCalls: 0, agentCalls: 0, inputBytes: 0, peakBytes: 0, repeatedAgentPrefixes: 0 });
const results = { everyday: metrics(), profile: metrics(), longHistory: metrics() };
const prefixes = new Set<string>();
let sample = results.everyday;
let intent: Act["intent"] = "other";
let topic: Topic = "chat";
let said = "";
const llm: LLMClient = {
  name: "offline-fixture",
  async chat(request: LLMRequest) {
    const bytes = payloadBytes([request.messages, request.tools ?? [], request.format ?? {}]);
    sample.inputBytes += bytes;
    sample.peakBytes = Math.max(sample.peakBytes, bytes);
    if (request.format) {
      sample.interpreterCalls++;
      const act: Act = { intent, person: intent === "list_tasks" ? "me" : "", answer: "none", task: "", change: "none", due: "", text: said };
      return say(JSON.stringify({ acts: [act], topic }));
    }
    sample.agentCalls++;
    if (sample === results.longHistory) {
      assert.ok(request.messages.some((m) => m.role === "user" && m.content.includes("team meeting 17.")), "lost a recent user turn");
    }
    if (request.messages.at(-1)?.role !== "tool") {
      // Count an exact first-round tools + system prefix reused from another
      // turn in this workload. No assumptions about tokenization or cache hits.
      const lead = request.messages.slice(0, request.messages.findIndex((m) => m.role !== "system"));
      const system = lead.map((m) => m.content).join("\n\n");
      const signature = JSON.stringify([request.tools, system.slice(0, request.cacheableSystemChars ?? system.length)]);
      if (prefixes.has(signature)) sample.repeatedAgentPrefixes++;
      prefixes.add(signature);
      return callTools(["get_company_profile", { topic: "company name" }]);
    }
    return say("Our business is called Crunch Tutor.");
  },
};

let counter = 0;
let clock = FIXED_NOW.getTime();
const rt = testRuntime(llm, {
  clock: () => new Date(clock), interpreter: new ModelInterpreter(llm), memoryAutoConsolidate: false,
  config: {
    scheduleIntake: { useModel: false },
    imessage: { contacts: "", contactsOnly: false, apiKey: undefined, wakeWord: "along", relay: "pending" },
    business: { enabled: false, email: "off", browser: "off", browserExecutable: undefined, browserHosts: undefined, companyPolicies: undefined, apiToken: undefined },
  },
});

async function send(text: string, act: Act["intent"], kind: Topic, expected: RegExp) {
  [said, intent, topic] = [text, act, kind];
  sample.turns++;
  clock += 61_000;
  const response = await rt.imessage.handle({
    sender: "+13105550403", chatType: "dm", conversationId: "benchmark-maya", messageId: `probe-${++counter}`, text,
  });
  assert.match(response.reply ?? "", expected, text);
  assert.equal(response.outbound?.length ?? 0, 0);
  assert.ok(!response.turn?.failed);
  if (response.turn) assert.ok(response.turn.toolResults.every((result) => result.ok), text);
  await rt.memory?.consolidate(COMPANIES.crunch);
}

try {
  const manager = await rt.resolveActor(USERS.crunchManager);
  for (const title of ["Prepare worksheets", "Check projector", "Buy spare pencils", "Print report cards"]) {
    const saved = await rt.registry.execute("create_ticket", { title, assignee: "Maya" },
      { actor: manager, sessionId: "setup", now: FIXED_NOW, source: "direct" });
    assert.ok(saved.ok);
  }
  for (const [text, act, kind, expected] of [
    ["What's on my list?", "list_tasks", "tasks", /Prepare worksheets/],
    ["Any messages for me?", "check_messages", "chat", /nothing new/i],
    ["When do I work?", "other", "schedule", /no schedule/i],
    ["How much do I have left to do?", "list_tasks", "tasks", /Print report cards/],
    ["Show my tasks", "list_tasks", "tasks", /Buy spare pencils/],
    ["Any replies?", "check_messages", "chat", /nothing new/i],
    ["Am I working Friday?", "other", "schedule", /no schedule/i],
    ["What are my open tasks?", "list_tasks", "tasks", /Check projector/],
    ["Did I get any responses?", "check_messages", "chat", /nothing new/i],
    ["Who is working tomorrow?", "other", "schedule", /no schedule/i],
    ["List my tasks", "list_tasks", "tasks", /Print report cards/],
    ["Check my messages", "check_messages", "chat", /nothing new/i],
  ] as const) await send(text, act, kind, expected);

  sample = results.profile;
  prefixes.clear();
  for (const text of ["What is our company called?", "What is the business name?", "What's our company name?"]) {
    await send(text, "other", "company", /Crunch Tutor/);
  }
  // Simulate old company-profile calls with large outputs, then check that the
  // actual user turns remain visible when asking additional questions.
  sample = results.longHistory;
  prefixes.clear();
  const actor = await rt.resolveActor(USERS.crunchEmployee);
  const key = { companyId: actor.companyId, userId: actor.userId, sessionId: "imessage:benchmark-maya" };
  for (let i = 0; i < 18; i++) {
    const id = `past-${i}`;
    rt.harness.sessions.append(key, [
      { role: "user", content: `Get the company profile again for team meeting ${i}.` },
      { role: "assistant", content: "", toolCalls: [{ id, name: "get_company_profile", arguments: {} }] },
      { role: "tool", toolName: "get_company_profile", toolCallId: id, content: JSON.stringify({ notes: "A detailed policy. ".repeat(100) }) },
      { role: "assistant", content: `The company is Crunch Tutor. We checked for meeting ${i}.` },
    ]);
  }
  for (let i = 0; i < 4; i++) await send(`What's our company name for meeting ${i + 18}?`, "other", "company", /Crunch Tutor/);
  console.log(JSON.stringify(results, null, 2));
} finally {
  rt.db.close();
}

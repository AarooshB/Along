import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config";
import { LLMError, type LLMClient } from "../src/harness/types";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { svcCtx, testRuntime, USERS, type TestRuntime } from "./helpers";

const draftText = "Draft an email to sam.parent@example.com saying Monday sessions are cancelled";
const draftCall = callTools(["email_draft", {
  to: ["sam.parent@example.com"],
  subject: "Monday sessions",
  body: "Hi, Monday sessions are cancelled.",
}]);
let rt: TestRuntime | undefined;
afterEach(() => { rt?.db.close(); rt = undefined; });

describe("model recovery before any tool call", () => {
  it("retries a blank first response and saves the requested draft once", async () => {
    const llm = new MockLLMClient([say(" "), (request) => {
      expect(request.tools?.some(({ name }) => name === "email_draft")).toBe(true);
      expect(request.messages.at(-1)).toMatchObject({ role: "system", content: expect.stringContaining("previous response was empty") });
      return draftCall;
    }]);
    rt = testRuntime(llm, { config: { business: { ...config.business, enabled: true, email: "mock", browser: "off" } } });
    const request = { userId: USERS.crunchManager, sessionId: "work", messageId: "draft-1", message: draftText };
    const result = await rt.chat(request);
    expect(result.reply).toMatch(/Saved email draft/);
    expect(result.trace.filter(({ type }) => type === "llm_retry")).toHaveLength(1);
    expect(result.usage).toMatchObject({ modelCalls: 2, toolCalls: 1 });
    expect(result.toolResults).toMatchObject([{ tool: "email_draft", status: "succeeded", verification: { status: "verified" } }]);
    expect((await rt.chat(request)).replayed).toBe(true);
    expect(llm.callCount).toBe(2);
  });

  it("stops after one empty retry and makes no action claim", async () => {
    const llm = new MockLLMClient([say(""), say("")]);
    rt = testRuntime(llm);
    const result = await rt.chat({ userId: USERS.cafeManager, sessionId: "work", message: "Hello" });
    expect(result.reply).toBe("I didn’t get a response. Please resend your request.");
    expect(result.toolResults).toEqual([]);
    expect(llm.callCount).toBe(2);
  });

  it("does not retry an empty answer after a verified task write", async () => {
    const llm = new MockLLMClient([callTools(["create_ticket", { title: "Order paper", assignee: "Maya Chen" }]), say("")]);
    rt = testRuntime(llm);
    const actorId = USERS.cafeManager;
    const result = await rt.chat({ userId: actorId, sessionId: "work", message: "Create a task for Maya Chen to order paper" });
    expect(result.reply).toMatch(/Saved ticket #\d+/);
    expect(result.toolResults).toMatchObject([{ tool: "create_ticket", ok: true, verification: { status: "verified" } }]);
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, actorId))).toMatchObject([{ title: "Order paper" }]);
    expect(result.trace.filter(({ type }) => type === "llm_retry")).toEqual([]);
    expect(llm.callCount).toBe(2);
  });

  it.each([{ maxIterations: 1 }, { llmRetries: 0 }])("honors the configured retry and round limits (%j)", async (limit) => {
    const llm = new MockLLMClient([say("")]);
    rt = testRuntime(llm, { config: limit });
    const result = await rt.chat({ userId: USERS.cafeManager, sessionId: "work", message: "Hello" });
    expect(result.failed).toBe(false);
    expect(llm.callCount).toBe(1);
  });

  it("does not stack provider retries on the empty-response retry", async () => {
    const outage = () => { throw new LLMError("Fixture provider unavailable", true); };
    for (const script of [[say(""), outage], [outage, say("")]]) {
      const llm = new MockLLMClient(script);
      rt = testRuntime(llm);
      try {
        const result = await rt.chat({ userId: USERS.cafeManager, sessionId: "work", message: "Hello" });
        expect(result.trace.filter(({ type }) => type === "llm_retry")).toHaveLength(1);
        expect(llm.callCount).toBe(2);
      } finally {
        rt.db.close();
        rt = undefined;
      }
    }
  });

  it("honors cancellation before considering a retry", async () => {
    const controller = new AbortController();
    let calls = 0;
    const llm: LLMClient = { name: "cancelling-fixture", async chat() {
      calls++;
      controller.abort();
      return say("");
    } };
    rt = testRuntime(llm);
    const actor = await rt.resolveActor(USERS.cafeManager);
    const result = await rt.harness.handleMessage({ actor, sessionId: "work", text: "Hello", signal: controller.signal });
    expect(result.failed).toBe(true);
    expect(calls).toBe(1);
  });
});

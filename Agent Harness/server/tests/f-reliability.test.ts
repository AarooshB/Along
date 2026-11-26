/**
 * Category F: reliability and security.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { guardReply } from "../src/harness/replyGuard";
import { LLMError } from "../src/harness/types";
import { OllamaClient } from "../src/llm/ollamaClient";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import type { TicketService } from "../src/contracts";
import { svcCtx, testRuntime, toolCtx, USERS } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("F model failures", () => {
  it("a model timeout fails the turn without retrying and without persisting it", async () => {
    const llm = new MockLLMClient([
      () => {
        throw new LLMError("Ollama did not answer within 120s (model timeout).", false);
      },
      say("back"),
    ]);
    const rt = testRuntime(llm);
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "hello" });
    expect(r.failed).toBe(true);
    expect(r.reply).toMatch(/model timeout/);
    expect(llm.callCount).toBe(1);
    await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "again" });
    expect(llm.requests[1].messages.map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("the Ollama client turns an aborted request into a non-retryable timeout error", async () => {
    const hang: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })));
      });
    const client = new OllamaClient({ host: "http://x", model: "m", timeoutMs: 20, fetchImpl: hang });
    await expect(client.chat({ messages: [] })).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/timeout/) });
  });

  it("retries a retryable LLM error once and records it in the trace", async () => {
    const llm = new MockLLMClient([
      () => {
        throw new LLMError("Could not reach Ollama (ECONNRESET)", true);
      },
      say("Recovered."),
    ]);
    const rt = testRuntime(llm);
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "hi" });
    expect(r.failed).toBe(false);
    expect(r.reply).toBe("Recovered.");
    expect(r.trace.find((e) => e.type === "llm_retry")).toMatchObject({ attempt: 1 });
  });

  it("invalid JSON from Ollama is a retryable error", async () => {
    const bad: typeof fetch = async () => new Response("not json{", { status: 200 });
    const client = new OllamaClient({ host: "http://x", model: "m", fetchImpl: bad });
    await expect(client.chat({ messages: [] })).rejects.toMatchObject({ retryable: true });
  });

  it("malformed JSON tool arguments become a validation error the model can fix", async () => {
    const rt = testRuntime(
      new MockLLMClient([
        { content: "", toolCalls: [{ id: "", name: "create_ticket", arguments: '{"title": "Order lids", "assignee": ' }] },
        say("Sorry, what should the task be?"),
      ]),
    );
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Order lids task for Maya" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
  });

  it("unknown tools are reported, not executed", async () => {
    const rt = testRuntime(new MockLLMClient([callTools(["delete_company", {}]), say("I can't do that.")]));
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Delete everything" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "unknown_tool" });
  });

  it("stops at the tool iteration limit and forces a final answer", async () => {
    // Distinct arguments each round (identical read calls are stopped earlier by the loop guard).
    const statuses = ["open", "in_progress", "done", "open", "done"];
    const loop = statuses.map((status, i) => callTools(["list_tickets", i === 3 ? {} : { status }]));
    const llm = new MockLLMClient([...loop, say("Here is what I found.")]);
    const rt = testRuntime(llm);
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "loop" });
    expect(r.trace.some((e) => e.type === "max_iterations_reached")).toBe(true);
    expect(llm.requests.at(-1)?.tools).toEqual([]);
    expect(r.reply).toBe("Here is what I found.");
  });
});

describe("F tool failures and false success claims", () => {
  const failingTickets = (): Partial<{ tickets: TicketService }> => ({
    tickets: {
      createTicket: async () => {
        throw new Error("database is locked");
      },
      getTicket: async () => null,
      updateTicket: async () => null,
      listTickets: async () => [],
    },
  });

  it("a tool execution error is reported as execution_error and the model is told it did NOT complete", async () => {
    const llm = new MockLLMClient([
      callTools(["create_ticket", { title: "Order lids", assignee: "Maya" }]),
      say("Sorry, saving the task failed. Please try again."),
    ]);
    const rt = testRuntime(llm, { services: failingTickets() });
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Maya should order lids" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "execution_error" });
    expect(JSON.parse(llm.requests[1].messages.at(-1)!.content).hint).toMatch(/did NOT complete/);
    expect(r.trace.some((e) => e.type === "reply_guard")).toBe(false);
  });

  it("if the model claims success after the tool failed, the reply guard appends a correction", async () => {
    const rt = testRuntime(
      new MockLLMClient([callTools(["create_ticket", { title: "Order lids", assignee: "Maya" }]), say("Done! I've created the task for Maya.")]),
      { services: failingTickets() },
    );
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Maya should order lids" });
    expect(r.reply).toMatch(/^Done! I've created the task for Maya\.\n\n⚠️ System check: create_ticket did not complete/);
    expect(r.trace.find((e) => e.type === "reply_guard")).toMatchObject({ reason: "unacknowledged create_ticket failure" });
  });

  it("if the model claims it created something without calling a tool, the guard flags it", async () => {
    const rt = testRuntime(new MockLLMClient([say("I've created ticket #4 for Maya to order lids.")]));
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Maya should order lids" });
    expect(r.reply).toMatch(/nothing was saved/);
  });

  it("guard does not fire on honest replies", () => {
    const mutating = () => true;
    const failed = [{ callId: "1", tool: "create_ticket", ok: false, error: "x" }];
    expect(guardReply("I couldn't create it: Alex doesn't work here.", failed, mutating).reason).toBeUndefined();
    expect(guardReply("Which Sam do you mean?", failed, mutating).reason).toBeUndefined();
    const ok = [{ callId: "1", tool: "create_ticket", ok: true }];
    expect(guardReply("I've created ticket #1.", ok, mutating).reason).toBeUndefined();
    expect(guardReply("We open at 10:00 tomorrow.", [], mutating).reason).toBeUndefined();
  });
});

describe("F authorization", () => {
  it("employees can't edit the company profile, even by calling the tool directly", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute(
      "update_company_profile",
      { description: "Hacked" },
      await toolCtx(rt, USERS.tutoringEmployee),
    );
    expect(r).toMatchObject({ ok: false, errorType: "permission_denied" });
    const p = await rt.services.companyProfile.getCompanyProfile(await svcCtx(rt, USERS.tutoringManager));
    expect(p?.description).not.toBe("Hacked");
  });

  it("unknown users are rejected before anything runs", async () => {
    const llm = new MockLLMClient([]);
    const rt = testRuntime(llm);
    await expect(rt.chat({ userId: "nobody", sessionId: "s", message: "hi" })).rejects.toThrow(/Unknown user/);
    expect(llm.callCount).toBe(0);
  });
});

describe("F duplicate requests and conversation isolation", () => {
  it("a redelivered message (same messageId) returns the stored result without re-running tools", async () => {
    const llm = new MockLLMClient([callTools(["create_ticket", { title: "Order lids", assignee: "Maya" }]), say("Created ticket #1.")]);
    const rt = testRuntime(llm);
    const req = { userId: USERS.cafeManager, sessionId: "s", message: "Maya should order lids", messageId: "imsg-123" };
    const first = await rt.chat(req);
    const second = await rt.chat(req);
    expect(second.replayed).toBe(true);
    expect(second.reply).toBe(first.reply);
    expect(llm.callCount).toBe(2);
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, USERS.cafeManager))).toHaveLength(1);
  });

  it("two users of the same company with the same session id have separate histories", async () => {
    const llm = new MockLLMClient([say("a"), say("b")]);
    const rt = testRuntime(llm);
    await rt.chat({ userId: USERS.cafeManager, sessionId: "same", message: "manager-only note" });
    await rt.chat({ userId: USERS.cafeEmployee, sessionId: "same", message: "hi" });
    expect(JSON.stringify(llm.requests[1].messages)).not.toContain("manager-only note");
  });

  it("reset clears only that identity's session", async () => {
    const llm = new MockLLMClient([say("a"), say("b"), say("c")]);
    const rt = testRuntime(llm);
    await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "one" });
    await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "retail one" });
    await rt.resetChat(USERS.cafeManager, "s");
    await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "retail two" });
    expect(llm.requests[2].messages.filter((m) => m.role === "user")).toHaveLength(2);
  });
});

describe("F persistence across restarts", () => {
  it("tickets, profile edits, drafts and conversation history survive a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-restart-"));
    dirs.push(dir);
    const dbPath = join(dir, "harness.db");

    const rt1 = testRuntime(
      new MockLLMClient([callTools(["create_ticket", { title: "Order lids", assignee: "Maya" }]), say("Created ticket #1.")]),
      { config: { dbPath } },
    );
    await rt1.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Maya should order lids" });
    const ctx1 = await svcCtx(rt1, USERS.cafeManager);
    await rt1.services.companyProfile.updateCompanyProfile(ctx1, { description: "Edited in the dashboard." });
    await rt1.services.scheduling.generateSchedule(ctx1, {});
    rt1.db.close();

    const llm2 = new MockLLMClient([say("You asked about lids.")]);
    const rt2 = testRuntime(llm2, { config: { dbPath } });
    const ctx2 = await svcCtx(rt2, USERS.cafeManager);
    expect(await rt2.services.tickets.listTickets(ctx2)).toMatchObject([{ title: "Order lids" }]);
    expect((await rt2.services.companyProfile.getCompanyProfile(ctx2))?.description).toBe("Edited in the dashboard.");
    expect(await rt2.services.scheduling.listDrafts(ctx2)).toHaveLength(1);
    await rt2.chat({ userId: USERS.cafeManager, sessionId: "s", message: "What did I ask before?" });
    const users = llm2.requests[0].messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(users).toEqual(["Maya should order lids", "What did I ask before?"]);
    rt2.db.close();
  });
});

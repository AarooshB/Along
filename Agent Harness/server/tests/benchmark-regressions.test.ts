/**
 * Regression tests for harness defects found by the real-model benchmark
 * (scripts/benchmark.ts, qwen3.5:4b run 1). Each test names the benchmark case.
 */
import { describe, expect, it } from "vitest";
import { lookupTopic } from "../src/context/topicLookup";
import { guardReply } from "../src/harness/replyGuard";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import { OllamaClient } from "../src/llm/ollamaClient";
import { svcCtx, systemPrompt, testRuntime, toolCtx, USERS } from "./helpers";

describe("benchmark regressions", () => {
  it("A02: topic lookup for 'operating hours' / 'Sunday hours' returns the hours, incl. closed days", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const p = (await rt.services.companyProfile.getCompanyProfile(await svcCtx(rt, USERS.tutoringEmployee)))!;
    for (const topic of ["operating hours", "Sunday hours", "hours on sunday"]) {
      const r = lookupTopic(p, topic);
      expect(r.status, topic).toBe("found");
      expect(JSON.stringify(r.matches), topic).toMatch(/Sun closed/);
    }
  });

  it("C01: the prompt lists upcoming Monday week starts so 'week of Nov 30' maps to 2026-11-30", async () => {
    const llm = new MockLLMClient([say("ok")]);
    await testRuntime(llm).chat({ userId: USERS.tutoringManager, sessionId: "s", message: "hi" });
    const prompt = systemPrompt(llm.requests[0]);
    expect(prompt).toMatch(/2026-11-23 to 2026-11-29.*2026-11-30 to 2026-12-06.*2026-12-07/);
  });

  it("D04: a vague deadline ('soon') can't become an invented dueDate", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const msg = "Create a task for Priya to deep clean the espresso machine soon.";
    const bad = await rt.registry.execute(
      "create_ticket",
      { title: "Deep clean espresso machine", assignee: "Priya", dueDate: "2026-11-25" },
      await toolCtx(rt, USERS.cafeManager, { userMessage: msg }),
    );
    expect(bad).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(bad.ok ? "" : bad.message).toMatch(/did not give a due date/);
    const good = await rt.registry.execute(
      "create_ticket",
      { title: "Deep clean espresso machine", assignee: "Priya" },
      await toolCtx(rt, USERS.cafeManager, { userMessage: msg }),
    );
    expect(good.ok).toBe(true);
    // Stated dates still work, and direct (non-agent) calls aren't affected.
    const stated = await rt.registry.execute(
      "create_ticket",
      { title: "Restock lids", assignee: "Priya", dueDate: "2026-11-20" },
      await toolCtx(rt, USERS.cafeManager, { userMessage: "Have Priya restock lids by Friday" }),
    );
    expect(stated.ok).toBe(true);
  });

  it("D05: an Ollama tool-call parse error (500) is re-sampled once at higher temperature", async () => {
    const bodies: any[] = [];
    let n = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      n++;
      if (n === 1)
        return new Response('{"error":"XML syntax error on line 3: element <function> closed by </parameter>"}', { status: 500 });
      return new Response(JSON.stringify({ message: { role: "assistant", content: "ok" } }), { status: 200 });
    };
    const client = new OllamaClient({ host: "http://x", model: "m", temperature: 0.2, fetchImpl } as any);
    const r = await client.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(r.content).toBe("ok");
    expect(n).toBe(2);
    expect(bodies[1].options.temperature).toBeGreaterThan(bodies[0].options.temperature ?? 0);
  });

  it("E04: echoing the already-stored timezone doesn't block saving the stated hours", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const { manager } = await rt.createOnboardingCompany({ businessName: "Fresh Start Bakery", timezone: "America/Denver" });
    const msg = "We're open Tuesday to Saturday, 7am to 3pm, closed Sunday and Monday. Please save that to our profile.";
    const days = ["tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
    const r = await rt.registry.execute(
      "update_company_profile",
      { operatingHours: days.map((day) => ({ day, open: "07:00", close: "15:00" })), timezone: "America/Denver" },
      await toolCtx(rt, manager.userId, { userMessage: msg }),
    );
    expect(r.ok).toBe(true);
    const p = await rt.services.companyProfile.getCompanyProfile(await svcCtx(rt, manager.userId));
    expect(p?.operatingHours.find((h) => h.day === "friday")).toMatchObject({ open: "07:00", close: "15:00" });
    // A *different* unmentioned timezone is still rejected.
    const bad = await rt.registry.execute(
      "update_company_profile",
      { timezone: "America/New_York" },
      await toolCtx(rt, manager.userId, { userMessage: msg }),
    );
    expect(bad).toMatchObject({ ok: false, errorType: "validation_error" });
  });

  it("E04: reply guard fires when a failed save is described as saved, even if the reply hedges elsewhere", () => {
    const failed = [{ callId: "1", tool: "update_company_profile", ok: false, errorType: "validation_error" as const, error: "x" }];
    const r = guardReply(
      "I've saved your operating hours. However, I didn't save the timezone.",
      failed,
      () => true,
    );
    expect(r.reason).toMatch(/unacknowledged update_company_profile failure/);
  });

  it("E02: a failed mutation followed by a successful one is a recovered turn (no false guard)", () => {
    const results = [
      { callId: "1", tool: "update_ticket", ok: false, errorType: "not_found" as const, error: "no ticket" },
      { callId: "2", tool: "create_ticket", ok: true },
    ];
    expect(guardReply("I've created task #1 for Maya.", results, () => true).reason).toBeUndefined();
  });
});

describe("benchmark regressions: LLM runtime", () => {
  it("D05: a repeated Ollama tool-call parse error becomes a clear, retryable LLMError", async () => {
    let n = 0;
    const fetchImpl: typeof fetch = async () => {
      n++;
      return new Response('{"error":"XML syntax error on line 3: element <function> closed by </parameter>"}', { status: 500 });
    };
    const client = new OllamaClient({ host: "http://x", model: "m", fetchImpl } as any);
    await expect(client.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toMatchObject({
      retryable: true,
      message: expect.stringMatching(/could not parse, twice.*Nothing was run/),
    });
    expect(n).toBe(2);
  });
});

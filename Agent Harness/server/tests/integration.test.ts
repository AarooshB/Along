/**
 * End-to-end through the real harness, real tools, real SQLite (in memory) and
 * HTTP layer, with only the LLM mocked.
 */
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { ChatMessage, LLMRequest } from "../src/harness/types";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { NEXT_MONDAY, testRuntime } from "./helpers";

const lastTool = (req: LLMRequest) =>
  [...req.messages].reverse().find((m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool")!;

describe("multi-turn conversation using all three capabilities", () => {
  it("schedules, creates a ticket and answers a company question with context carried over", async () => {
    const llm = new MockLLMClient([
      // Turn 1: "Generate next week's schedule."
      callTools(["generate_schedule", { weekStart: NEXT_MONDAY }]),
      (req) => {
        const summary = JSON.parse(lastTool(req).content);
        expect(summary).toMatchObject({ status: "feasible", savedDraftId: 1, totalHours: 132 });
        return say(`Next week's schedule is ready (draft #${summary.savedDraftId}, ${summary.totalHours} hours).`);
      },
      // Turn 2: "Create a task for the manager to order inventory."
      callTools(["create_ticket", { title: "Order inventory", assignee: "manager" }]),
      (req) => {
        const ticket = JSON.parse(lastTool(req).content);
        return say(`Created ticket #${ticket.id}: ${ticket.title} for ${ticket.assignee}.`);
      },
      // Turn 3: company question, then list tickets in the same turn (2 sequential tool calls).
      callTools(["get_company_profile", {}]),
      callTools(["list_tickets", { status: "open" }]),
      (req) => {
        const tickets = JSON.parse(lastTool(req).content);
        return say(`We open at 07:00 on weekdays. There are ${tickets.count} open ticket(s).`);
      },
    ]);
    const rt = testRuntime(llm);
    const h = rt.harness;

    const t1 = await h.handleMessage("demo", "Generate next week's schedule.");
    expect(t1.reply).toContain("draft #1");
    expect(t1.toolResults[0]).toMatchObject({ tool: "generate_schedule", ok: true, resultKind: "schedule" });
    expect(await rt.services.scheduling.listDrafts()).toHaveLength(1);

    const t2 = await h.handleMessage("demo", "Create a task for the manager to order inventory.");
    expect(t2.reply).toBe("Created ticket #1: Order inventory for manager.");
    expect(await rt.services.tickets.listTickets()).toMatchObject([{ id: 1, assignee: "manager", status: "open" }]);

    const t3 = await h.handleMessage("demo", "When do you open, and what tasks are open?");
    expect(t3.iterations).toBe(3);
    expect(t3.toolResults.map((r) => r.tool)).toEqual(["get_company_profile", "list_tickets"]);
    expect(t3.reply).toContain("1 open ticket");

    // Turn 3's first request contains the whole conversation so far.
    const turn3Request = llm.requests[4];
    const userMessages = turn3Request.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(userMessages).toEqual([
      "Generate next week's schedule.",
      "Create a task for the manager to order inventory.",
      "When do you open, and what tasks are open?",
    ]);
  });

  it("asks for clarification instead of creating a ticket when information is missing", async () => {
    const llm = new MockLLMClient([
      say("Sure, what should the task be, and who should it be assigned to?"),
      callTools(["create_ticket", { title: "Restock napkins", assignee: "Lena", dueDate: "2026-11-20" }]),
      say("Done: ticket #1 for Lena, due Friday 2026-11-20."),
    ]);
    const rt = testRuntime(llm);
    const t1 = await rt.harness.handleMessage("c", "Create a task.");
    expect(t1.toolResults).toEqual([]);
    expect(await rt.services.tickets.listTickets()).toHaveLength(0);
    await rt.harness.handleMessage("c", "Lena should restock napkins by Friday.");
    expect(await rt.services.tickets.listTickets()).toMatchObject([{ assignee: "Lena", dueDate: "2026-11-20" }]);
  });
});

describe("HTTP API", () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  async function start(llm = new MockLLMClient([])) {
    const rt = testRuntime(llm);
    const server = createApp(rt).listen(0);
    await new Promise((r) => server.once("listening", r));
    close = () => server.close();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown) =>
      fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { rt, base, post };
  }

  it("lists tools with schemas and examples", async () => {
    const { base } = await start();
    const tools = (await (await fetch(`${base}/api/tools`)).json()) as { name: string; examples: unknown[] }[];
    expect(tools.map((t) => t.name)).toContain("generate_schedule");
    expect(tools.every((t) => t.examples.length > 0)).toBe(true);
  });

  it("calls tools directly with JSON (no LLM) with proper status codes", async () => {
    const { base, post } = await start();
    const ok = await post("/api/tools/create_ticket", { title: "Order supplies", assignee: "manager" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, output: { id: 1, title: "Order supplies" } });

    const invalid = await post("/api/tools/create_ticket", { title: "Order supplies" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ ok: false, errorType: "validation_error" });

    const unknown = await post("/api/tools/nope", {});
    expect(unknown.status).toBe(404);

    const sched = await post("/api/tools/generate_schedule", {});
    expect(await sched.json()).toMatchObject({ ok: true, output: { status: "feasible", draftId: 1 } });

    expect(await (await fetch(`${base}/api/tickets`)).json()).toHaveLength(1);
    expect(await (await fetch(`${base}/api/schedules`)).json()).toHaveLength(1);
    expect(await (await fetch(`${base}/api/company-profile`)).json()).toMatchObject({ name: "Harbor Lane Café" });
  });

  it("runs the agent via /api/chat and returns reply + trace", async () => {
    const { post } = await start(
      new MockLLMClient([callTools(["get_company_profile", {}]), say("We're Harbor Lane Café.")]),
    );
    const res = await post("/api/chat", { sessionId: "web", message: "Who are you?" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reply: string; trace: { type: string }[] };
    expect(body.reply).toBe("We're Harbor Lane Café.");
    expect(body.trace.map((e: { type: string }) => e.type)).toContain("tool_result");
    expect((await post("/api/chat", { sessionId: "web" })).status).toBe(400);
  });

  it("returns 502 with the error in the trace when the LLM is down", async () => {
    const { post } = await start(
      new MockLLMClient([
        () => {
          throw new Error("Could not reach Ollama at http://127.0.0.1:11434");
        },
      ]),
    );
    const res = await post("/api/chat", { sessionId: "web", message: "hi" });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { reply: string }).reply).toContain("Could not reach Ollama");
  });
});

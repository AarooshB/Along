/**
 * End-to-end through the real harness, tools, SQLite (in memory) and the HTTP
 * layer, with only the LLM mocked.
 */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, lastTool, NEXT_MONDAY, testRuntime, USERS } from "./helpers";

describe("multi-turn conversation using every capability", () => {
  it("schedules, creates a ticket, and answers a company question with context carried over", async () => {
    const llm = new MockLLMClient([
      callTools(["generate_schedule", { weekStart: NEXT_MONDAY }]),
      (req) => {
        const summary = JSON.parse(lastTool(req).content);
        expect(summary).toMatchObject({ status: "feasible", savedDraftId: 1, totalHours: 153 });
        return say(`Next week's schedule is ready (draft #${summary.savedDraftId}).`);
      },
      callTools(["create_ticket", { title: "Order inventory", assignee: "Maya" }]),
      (req) => say(`Created ticket #${JSON.parse(lastTool(req).content).ticket.id}.`),
      callTools(["list_tickets", { status: "open" }]),
      (req) => say(`There are ${JSON.parse(lastTool(req).content).count} open ticket(s).`),
    ]);
    const rt = testRuntime(llm);
    const chat = (message: string) => rt.chat({ userId: USERS.cafeManager, sessionId: "demo", message });

    try {
      expect((await chat("Generate next week's schedule.")).reply).toMatch(/draft #1/i);
      expect((await chat("Create a task for Maya to order inventory.")).reply).toBe("Created ticket #1.");
      const t3 = await chat("What tasks are open?");
      expect(t3.reply).toContain("1 open ticket");
      const users = llm.requests[4].messages.filter((m) => m.role === "user").map((m) => m.content);
      expect(users).toHaveLength(3);
    } finally {
      rt.db.close();
    }
  });
});

describe("HTTP API", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(llm = new MockLLMClient([])) {
    const rt = testRuntime(llm);
    const server = createApp(rt).listen(0, "127.0.0.1");
    close = () => new Promise<void>(resolve => server.close(() => {
      rt.db.close();
      resolve();
    }));
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = (method: string, path: string, body?: unknown, userId?: string) =>
      fetch(base + path, {
        method,
        headers: { "content-type": "application/json", ...(userId ? { "x-user-id": userId } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { rt, base, send };
  }

  it("lists companies (all fictional demo data) and testing identities", async () => {
    const { send } = await start();
    const companies = (await (await send("GET", "/api/companies")).json()) as { companyId: string; dataClassification: string }[];
    expect(companies.map((c) => c.companyId).sort()).toEqual(Object.values(COMPANIES).sort());
    expect(companies.every((c) => c.dataClassification === "fictional_demo")).toBe(true);
    const ids = (await (await send("GET", `/api/identities?companyId=${COMPANIES.retail}`)).json()) as { role: string }[];
    expect(ids.map((i) => i.role).sort()).toEqual(["employee", "manager"]);
  });

  it("returns the identity's own company profile, and 401 without a known identity", async () => {
    const { send } = await start();
    const res = await send("GET", "/api/company-profile", undefined, USERS.tutoringEmployee);
    expect(((await res.json()) as { profile: { businessName: string } }).profile.businessName).toBe("BrightPath Learning Center");
    expect((await send("GET", "/api/company-profile")).status).toBe(401);
    expect((await send("GET", "/api/company-profile", undefined, "mallory")).status).toBe(401);
  });

  it("lets managers edit their own profile; rejects employees, other companies and invalid data", async () => {
    const { send } = await start();
    const get = async (u: string) => ((await (await send("GET", "/api/company-profile", undefined, u)).json()) as { profile: Record<string, unknown> }).profile;
    const profile = await get(USERS.cafeManager);

    const ok = await send("PUT", "/api/company-profile", { profile: { ...profile, description: "Edited" } }, USERS.cafeManager);
    expect(ok.status).toBe(200);
    expect((await get(USERS.cafeManager)).description).toBe("Edited");

    expect((await send("PUT", "/api/company-profile", { profile }, USERS.cafeEmployee)).status).toBe(403);
    expect((await send("PUT", "/api/company-profile", { profile }, USERS.retailManager)).status).toBe(403);
    const bad = await send("PUT", "/api/company-profile", { profile: { ...profile, timezone: "Mars/Olympus" } }, USERS.cafeManager);
    expect(bad.status).toBe(400);
    expect((await get(USERS.retailManager)).businessName).toBe("Maple & Main Goods");
  });

  it("runs direct tool calls as the chosen identity with proper status codes", async () => {
    const { send } = await start();
    const ok = await send("POST", "/api/tools/create_ticket", { title: "Order supplies", assignee: "manager" }, USERS.retailManager);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, output: { ticket: { id: 1, companyId: COMPANIES.retail } } });
    expect((await send("POST", "/api/tools/create_ticket", { title: "Order supplies" }, USERS.retailManager)).status).toBe(400);
    expect((await send("POST", "/api/tools/nope", {}, USERS.retailManager)).status).toBe(404);
    expect((await send("POST", "/api/tools/generate_schedule", {}, USERS.retailEmployee)).status).toBe(403);
    expect((await send("POST", "/api/tools/update_ticket", { ticketId: 1, status: "done" }, USERS.cafeManager)).status).toBe(404);

    expect(await (await send("GET", "/api/tickets", undefined, USERS.retailManager)).json()).toHaveLength(1);
    expect(await (await send("GET", "/api/tickets", undefined, USERS.cafeManager)).json()).toHaveLength(0);
  });

  it("runs the agent via /api/chat and returns reply, identity and trace", async () => {
    const { send } = await start(new MockLLMClient([callTools(["get_company_profile", {}]), say("We're Maple & Main Goods.")]));
    const res = await send("POST", "/api/chat", { userId: USERS.retailEmployee, sessionId: "web", message: "Who are we?" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reply: string; actor: { companyId: string }; trace: { type: string }[] };
    expect(body.reply).toBe("We're Maple & Main Goods.");
    expect(body.actor.companyId).toBe(COMPANIES.retail);
    expect(body.trace.map((e) => e.type)).toEqual(expect.arrayContaining(["context", "tool_result", "final_response"]));
    expect((await send("POST", "/api/chat", { sessionId: "web", message: "hi" })).status).toBe(400);
    expect((await send("POST", "/api/chat", { userId: "ghost", sessionId: "web", message: "hi" })).status).toBe(401);
  });

  it("creates an onboarding company with a manager identity", async () => {
    const { send } = await start();
    const res = await send("POST", "/api/companies", { businessName: "Fresh Start Bakery", timezone: "America/Denver" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { profile: { companyId: string; dataClassification: string }; manager: { userId: string } };
    expect(body.profile).toMatchObject({ companyId: "fresh-start-bakery", dataClassification: "customer_supplied" });
    expect((await send("GET", "/api/company-profile", undefined, body.manager.userId)).status).toBe(200);
    expect((await send("POST", "/api/companies", { businessName: "X", timezone: "Nowhere/Land" })).status).toBe(400);
  });

  it("returns 502 with the error in the trace when the LLM is down", async () => {
    const { send } = await start(
      new MockLLMClient([
        () => {
          throw new Error("Could not reach Ollama at http://127.0.0.1:11434");
        },
      ]),
    );
    const res = await send("POST", "/api/chat", { userId: USERS.cafeManager, sessionId: "web", message: "hi" });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { reply: string }).reply).toContain("Could not reach Ollama");
  });
});

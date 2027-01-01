/**
 * Integration-boundary contract test: the harness runs with ACTION/MEMORY engine
 * mode "http" against the reference engine server (no Photon, no real engines).
 * Proves the HTTP adapters and the documented wire format work end to end.
 */
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReferenceEngineApp } from "../src/adapters/http/referenceServer";
import { EngineHttpClient, HttpCompanyProfileService, HttpSchedulingService, HttpTicketService } from "../src/adapters/http";
import { createLocalServices } from "../src/bootstrap";
import type { ServiceContext, Ticket } from "../src/contracts";
import { openDatabase } from "../src/local/db";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, FIXED_NOW, seedOf, svcCtx, testConfig, testRuntime, toolCtx, USERS } from "./helpers";

let server: Server;
let url = "";
const API_KEY = "test-key";
const engineDb = openDatabase(":memory:");

beforeAll(async () => {
  const { services } = createLocalServices(testConfig(), engineDb, () => FIXED_NOW);
  server = createReferenceEngineApp(services, { apiKey: API_KEY }).listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  try {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  } finally {
    engineDb.close();
  }
});

const httpRuntime = (llm = new MockLLMClient([])) =>
  testRuntime(llm, {
    config: {
      adapters: {
        action: "http",
        memory: "http",
        actionEngineUrl: url,
        memoryEngineUrl: url,
        apiKey: API_KEY,
        timeoutMs: 5000,
      },
    },
  });

describe("HTTP adapters against the reference engine API", () => {
  it("uses a valid page size for a deadline lookup against the reference engine", async () => {
    const rt = httpRuntime();
    try {
      const service = await svcCtx(rt, USERS.crunchManager);
      const { ticket } = await rt.services.tickets.createTicket(service, {
        title: "Order paper", assignee: "manager", dueDate: "2026-11-20",
      });
      const ctx = await toolCtx(rt, USERS.crunchManager);
      const result = await rt.registry.execute("date_time", { op: "until", event: "next_task_due" }, ctx);
      expect(result).toMatchObject({ ok: true, output: { found: true, label: expect.stringContaining(`#${ticket.id} `) } });
    } finally { rt.db.close(); }
  });

  it("chat turn: profile from the Memory Engine, ticket created in the Action Engine", async () => {
    const llm = new MockLLMClient([
      (req) => {
        expect(req.messages[0].content).toContain("Maple & Main Goods");
        return callTools(["create_ticket", { title: "Prepare the store", assignee: "Alex", dueDate: "2026-11-19", dueTime: "09:00" }]);
      },
      say("Created."),
    ]);
    const rt = httpRuntime(llm);
    const r = await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "Alex should prepare the store tomorrow at 9" });
    expect(r.toolResults[0]).toMatchObject({ ok: true, output: { ticket: { assignee: "Alex Kim", companyId: COMPANIES.retail } } });
    // The ticket lives in the engine's database, scoped to the company.
    const ctx = await svcCtx(rt, USERS.retailManager);
    const listed = await rt.services.tickets.listTickets(ctx);
    const created = listed.find((ticket) => ticket.title === "Prepare the store");
    expect(created).toBeDefined();
    const updated = await rt.services.tickets.updateTicket(ctx, { ticketId: created!.id, status: "done" });
    expect(updated).toMatchObject({ id: created!.id, status: "done", companyId: COMPANIES.retail });
    expect(await rt.services.tickets.getTicket(ctx, created!.id)).toEqual(updated);
  });

  it("maps engine errors to structured tool errors (not_found, validation, permission)", async () => {
    const rt = httpRuntime();
    const cafe = await toolCtx(rt, USERS.cafeManager);
    expect(await rt.registry.execute("update_ticket", { ticketId: 9999, status: "done" }, cafe)).toMatchObject({
      ok: false,
      errorType: "not_found",
    });
    expect(await rt.registry.execute("create_ticket", { title: "Order lids", assignee: "Zed" }, cafe)).toMatchObject({
      ok: false,
      errorType: "validation_error",
    });
    const badKey = new EngineHttpClient({ baseUrl: url, apiKey: "wrong" });
    await expect(badKey.request(await svcCtx(rt, USERS.cafeManager), "GET", "/profile")).rejects.toMatchObject({
      code: "permission_denied",
    });
  });

  it("preserves Unicode titles when creating tickets through the Action Engine", async () => {
    const rt = httpRuntime();
    try {
      const title = "Update the café’s 抹茶 menu";
      const ctx = await toolCtx(rt, USERS.cafeManager);
      const result = await rt.registry.execute("create_ticket", { title, assignee: "Maya" }, ctx);
      expect(result).toMatchObject({ ok: true, output: { ticket: { title } } });
    } finally {
      rt.db.close();
    }
  });

  it("rejects employee writes at the Memory Engine boundary", async () => {
    const rt = httpRuntime();
    try {
      const employee = await svcCtx(rt, USERS.cafeEmployee);
      const profile = seedOf(COMPANIES.cafe).profile;
      await expect(rt.services.companyProfile.updateCompanyProfile(employee, { description: "Changed" }))
        .rejects.toMatchObject({ code: "permission_denied" });
      await expect(rt.services.companyProfile.replaceCompanyProfile(employee, { ...profile, description: "Changed" }))
        .rejects.toMatchObject({ code: "permission_denied" });
    } finally {
      rt.db.close();
    }
  });

  it("round-trips a schedule draft by ID and rejects a mismatched draft response", async () => {
    const rt = httpRuntime();
    try {
      const r = await rt.registry.execute("generate_schedule", {}, await toolCtx(rt, USERS.tutoringManager));
      expect(r).toMatchObject({ ok: true, output: { status: "feasible", companyId: COMPANIES.tutoring } });
      const ctx = await svcCtx(rt, USERS.tutoringManager);
      const draft = await rt.services.scheduling.getDraft(ctx);
      expect(draft?.id).toBeGreaterThan(0);
      expect(await rt.services.scheduling.getDraft(ctx, draft!.id)).toEqual(draft);

      const wrongDraft = new HttpSchedulingService(new EngineHttpClient({
        baseUrl: url,
        fetchImpl: async () => Response.json(draft),
      }));
      await expect(wrongDraft.getDraft(ctx, draft!.id + 1)).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      rt.db.close();
    }
  });

  it("an unreachable engine is a clear execution error, not a crash", async () => {
    const rt = testRuntime(new MockLLMClient([]), {
      config: { adapters: { action: "http", memory: "mock", actionEngineUrl: "http://127.0.0.1:1", memoryEngineUrl: "", apiKey: "", timeoutMs: 500 } },
    });
    const r = await rt.registry.execute("list_tickets", {}, await toolCtx(rt, USERS.cafeManager));
    expect(r).toMatchObject({ ok: false, errorType: "execution_error" });
    expect(r.ok || r.message).toMatch(/Engine request failed/);
  });
});

describe("HTTP engine response validation", () => {
  const ctx: ServiceContext = {
    companyId: COMPANIES.cafe,
    actor: { userId: USERS.cafeManager, role: "manager" },
  };
  const ticket: Ticket = {
    id: 1,
    companyId: COMPANIES.cafe,
    title: "Order paper cups",
    description: "",
    assignee: "manager",
    assigneeEmployeeId: null,
    dueDate: null,
    dueTime: null,
    status: "open",
    createdBy: USERS.cafeManager,
    createdAt: FIXED_NOW.toISOString(),
    updatedAt: FIXED_NOW.toISOString(),
  };
  const engineWith = (body: unknown) =>
    new EngineHttpClient({ baseUrl: "http://engine.test", fetchImpl: async () => Response.json(body) });

  it("uses the HTTP status when the engine supplies a vendor-specific error code", async () => {
    const http = new EngineHttpClient({
      baseUrl: "http://engine.test",
      fetchImpl: async () => Response.json({ error: { code: "ticket_missing", message: "No such ticket" } }, { status: 404 }),
    });
    await expect(new HttpTicketService(http).getTicket(ctx, ticket.id)).resolves.toBeNull();
  });

  it("reports an interrupted response body as an unavailable engine", async () => {
    const http = new EngineHttpClient({
      baseUrl: "http://engine.test",
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.error(new Error("Connection closed during read"));
        },
      })),
    });
    await expect(http.request(ctx, "GET", "/tickets")).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("Connection closed during read"),
    });
  });

  it("rejects missing ticket lists and lists containing another company's ticket", async () => {
    const missing = new HttpTicketService(engineWith(null));
    await expect(missing.listTickets(ctx)).rejects.toMatchObject({ code: "unavailable" });

    const mixed = new HttpTicketService(engineWith([ticket, { ...ticket, companyId: COMPANIES.retail }]));
    await expect(mixed.listTickets(ctx)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("rejects wrong-company and wrong-ticket mutation responses", async () => {
    const wrongCompany = new HttpTicketService(
      engineWith({ ticket: { ...ticket, companyId: COMPANIES.retail }, deduplicated: false }),
    );
    await expect(wrongCompany.createTicket(ctx, { title: ticket.title, assignee: ticket.assignee }))
      .rejects.toMatchObject({ code: "unavailable" });

    const wrongTicket = new HttpTicketService(engineWith({ ...ticket, id: 2 }));
    await expect(wrongTicket.getTicket(ctx, ticket.id)).rejects.toMatchObject({ code: "unavailable" });
    await expect(wrongTicket.updateTicket(ctx, { ticketId: ticket.id, status: "done" }))
      .rejects.toMatchObject({ code: "unavailable" });
  });

  it("rejects another company's profile on patch and replace", async () => {
    const profiles = new HttpCompanyProfileService(engineWith(seedOf(COMPANIES.retail).profile));
    await expect(profiles.updateCompanyProfile(ctx, { businessName: "Harbor Café" }))
      .rejects.toMatchObject({ code: "unavailable" });
    await expect(profiles.replaceCompanyProfile(ctx, seedOf(COMPANIES.cafe).profile))
      .rejects.toMatchObject({ code: "unavailable" });
  });
});

/**
 * Category D: ticket management (service + tools + permissions + isolation).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EngineHttpClient, HttpTicketService } from "../src/adapters/http";
import { GroupStore } from "../src/channels/groups";
import { openDatabase } from "../src/local/db";
import { SqliteTicketService } from "../src/local/sqliteTicketService";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { COMPANIES, FIXED_NOW, svcCtx, testRuntime, toolCtx, USERS, type TestRuntime } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ctxFor = (companyId: string, userId = "u") => ({ companyId, actor: { userId, role: "manager" as const } });

async function create(rt: TestRuntime, userId: string, args: Record<string, unknown>) {
  return rt.registry.execute("create_ticket", args, await toolCtx(rt, userId));
}

describe("D SqliteTicketService", () => {
  it("creates tickets with all fields and defaults", async () => {
    const svc = new SqliteTicketService(openDatabase(":memory:"), () => FIXED_NOW);
    const { ticket, deduplicated } = await svc.createTicket(ctxFor("c1", "maya"), {
      title: "Order supplies",
      assignee: "manager",
      dueDate: "2026-11-20",
    });
    expect(deduplicated).toBe(false);
    expect(ticket).toEqual({
      id: 1,
      companyId: "c1",
      title: "Order supplies",
      description: "",
      assignee: "manager",
      assigneeEmployeeId: null,
      dueDate: "2026-11-20",
      dueTime: null,
      status: "open",
      createdBy: "maya",
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
    });
  });

  it("persists tickets across a database reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
    dirs.push(dir);
    const path = join(dir, "tickets.db");
    const db1 = openDatabase(path);
    await new SqliteTicketService(db1).createTicket(ctxFor("c1"), { title: "Order inventory", assignee: "manager" });
    db1.close();
    const db2 = openDatabase(path);
    const tickets = await new SqliteTicketService(db2).listTickets(ctxFor("c1"));
    db2.close();
    expect(tickets).toMatchObject([{ title: "Order inventory", companyId: "c1" }]);
  });

  it("filters by status / assignee (name, first name or role) and limit", async () => {
    const svc = new SqliteTicketService(openDatabase(":memory:"));
    const c = ctxFor("c1");
    await svc.createTicket(c, { title: "One", assignee: "Manager" });
    await svc.createTicket(c, { title: "Two", assignee: "Priya Patel", status: "done" });
    await svc.createTicket(c, { title: "Three", assignee: "manager" });
    expect((await svc.listTickets(c)).map((t) => t.title)).toEqual(["Three", "Two", "One"]);
    expect((await svc.listTickets(c, { assignee: "MANAGER" })).map((t) => t.title)).toEqual(["Three", "One"]);
    expect((await svc.listTickets(c, { assignee: "priya" })).map((t) => t.title)).toEqual(["Two"]);
    expect((await svc.listTickets(c, { status: "done" })).map((t) => t.title)).toEqual(["Two"]);
    expect(await svc.listTickets(c, { limit: 1 })).toHaveLength(1);
  });

  it("isolates tickets by company for list, get and update", async () => {
    const svc = new SqliteTicketService(openDatabase(":memory:"));
    const { ticket } = await svc.createTicket(ctxFor("a"), { title: "Secret A task", assignee: "x" });
    expect(await svc.listTickets(ctxFor("b"))).toEqual([]);
    expect(await svc.getTicket(ctxFor("b"), ticket.id)).toBeNull();
    expect(await svc.updateTicket(ctxFor("b"), { ticketId: ticket.id, status: "done" })).toBeNull();
    expect((await svc.getTicket(ctxFor("a"), ticket.id))?.status).toBe("open");
  });

  it("keeps a status change and reassignment made at the same time", async () => {
    const db = openDatabase(":memory:");
    try {
      const svc = new SqliteTicketService(db);
      const manager = ctxFor("c");
      const { ticket } = await svc.createTicket(manager, {
        title: "Order lids",
        assignee: "Maya Chen",
        assigneeEmployeeId: "maya",
        dueDate: "2026-11-20",
        dueTime: "10:00",
      });

      await Promise.all([
        svc.updateTicket(manager, { ticketId: ticket.id, status: "in_progress" }),
        svc.updateTicket(manager, { ticketId: ticket.id, assignee: "Priya Singh", assigneeEmployeeId: "priya" }),
      ]);

      expect(await svc.getTicket(manager, ticket.id)).toMatchObject({
        status: "in_progress",
        assignee: "Priya Singh",
        assigneeEmployeeId: "priya",
        dueDate: "2026-11-20",
        dueTime: "10:00",
      });
    } finally {
      db.close();
    }
  });

  it("returns the existing open ticket instead of creating a duplicate", async () => {
    const svc = new SqliteTicketService(openDatabase(":memory:"));
    const input = { title: "Order lids", assignee: "Maya Chen", dueDate: "2026-11-20" };
    const first = await svc.createTicket(ctxFor("c"), input);
    const second = await svc.createTicket(ctxFor("c"), { ...input, title: "  order LIDS " });
    expect(second).toMatchObject({ deduplicated: true, ticket: { id: first.ticket.id } });
    expect(await svc.listTickets(ctxFor("c"))).toHaveLength(1);
    // A different due date is a different task; another company is independent.
    expect((await svc.createTicket(ctxFor("c"), { ...input, dueDate: "2026-11-21" })).deduplicated).toBe(false);
    expect((await svc.createTicket(ctxFor("other"), input)).deduplicated).toBe(false);
  });
});

describe("D list_tickets visibility before pagination", () => {
  it("finds assigned, reported and role tickets behind 100 newer coworker tasks", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const manager = await svcCtx(rt, USERS.cafeManager);
      const lena = await svcCtx(rt, USERS.cafeEmployee);
      const tickets = rt.services.tickets;
      const priya = { assignee: "Priya Patel", assigneeEmployeeId: "cafe-3" };
      const { ticket } = await tickets.createTicket(manager, { title: "Clean tables", assignee: "Lena Novak", assigneeEmployeeId: lena.actor.employeeId });
      await tickets.createTicket(lena, { title: "Check supplies", ...priya });
      await tickets.createTicket(manager, { title: "Restock beans", assignee: "manager" });
      for (let i = 0; i < 100; i++) await tickets.createTicket(manager, { title: "Private task " + i, ...priya });
      const staff = await toolCtx(rt, USERS.cafeEmployee);
      const list = (filter: object) => rt.registry.execute("list_tickets", filter, staff);
      expect(await list({})).toMatchObject({ ok: true, output: { count: 3, tickets: [
        { title: "Restock beans" }, { title: "Check supplies" }, { title: "Clean tables" },
      ] } });
      expect(await list({ limit: 1 })).toMatchObject({ output: { count: 1, tickets: [{ title: "Restock beans" }] } });
      expect(await list({ assignee: "priya", status: "open" })).toMatchObject({
        output: { count: 1, tickets: [{ title: "Check supplies" }] },
      });
      expect(await list({ status: "done" })).toMatchObject({ output: { count: 0 } });
      const dm = await toolCtx(rt, USERS.cafeEmployee, { userMessage: "Mark clean tables done" });
      dm.actor = { ...dm.actor, directMessage: true };
      expect(await rt.registry.execute("update_ticket", { ticketId: ticket.id, status: "done" }, dm))
        .toMatchObject({ ok: true, output: { ticket: { status: "done" } } });
    } finally { rt.db.close(); }
  });

  it("filters by company, channel and topic before applying the group limit and staff permissions", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    try {
      const groups = new GroupStore(rt.db);
      const room = { channel: "telegram", conversationId: "telegram:11:-22:topic:3" };
      const manager = await svcCtx(rt, USERS.cafeManager);
      const createTask = async (title: string, employee?: string) => (await rt.services.tickets.createTicket(manager, {
        title, assignee: employee ? "Priya Patel" : "manager", assigneeEmployeeId: employee,
      })).ticket.id;
      groups.share(manager.companyId, room, await createTask("Shared task"));
      groups.share(manager.companyId, room, await createTask("Priya's task", "cafe-3"));
      for (let i = 0; i < 100; i++) {
        const id = await createTask("Outside " + i);
        groups.share(manager.companyId, { ...room, channel: "imessage" }, id);
        groups.share(manager.companyId, { ...room, conversationId: "telegram:11:-22:topic:4" }, id);
      }
      const list = async (user: string) => {
        const ctx = await toolCtx(rt, user);
        ctx.actor = { ...ctx.actor, group: room };
        return rt.registry.execute("list_tickets", { limit: 1 }, ctx);
      };
      expect(await list(USERS.cafeManager)).toMatchObject({ ok: true, output: { count: 1, tickets: [{ title: "Priya's task" }] } });
      expect(await list(USERS.cafeEmployee)).toMatchObject({ ok: true, output: { count: 1, tickets: [{ title: "Shared task" }] } });
      expect(await list(USERS.retailManager)).toMatchObject({ ok: true, output: { count: 0 } });
    } finally { rt.db.close(); }
  });

  it("keeps the HTTP query compatible and rechecks the returned rows against the group", async () => {
    const urls: string[] = [];
    const row = { companyId: COMPANIES.cafe, description: "", status: "open", assignee: "manager",
      assigneeEmployeeId: null, dueDate: null, dueTime: null, createdBy: USERS.cafeManager,
      createdAt: FIXED_NOW.toISOString(), updatedAt: FIXED_NOW.toISOString() };
    const tickets = new HttpTicketService(new EngineHttpClient({
      baseUrl: "http://engine.test", fetchImpl: async url => {
        urls.push(String(url));
        return Response.json([{ ...row, id: 2, title: "Private" }, { ...row, id: 1, title: "Shared" }]);
      },
    }));
    const rt = testRuntime(new MockLLMClient([]), { services: { tickets } });
    try {
      const ctx = await toolCtx(rt, USERS.cafeManager);
      const group = { channel: "imessage", conversationId: "lobby" };
      new GroupStore(rt.db).share(ctx.actor.companyId, group, 1);
      ctx.actor = { ...ctx.actor, group };
      expect(await rt.registry.execute("list_tickets", { limit: 1 }, ctx))
        .toMatchObject({ ok: true, output: { count: 1, tickets: [{ title: "Shared" }] } });
      expect(urls).toEqual(["http://engine.test/v1/companies/harbor-lane-cafe/tickets?limit=100"]);
    } finally { rt.db.close(); }
  });
});

describe("D create_ticket: assignees and due dates", () => {
  it("resolves a first name to the company's employee", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await create(rt, USERS.retailManager, { title: "Prepare the store", assignee: "alex" });
    expect(r.ok && r.output).toMatchObject({
      ticket: { assignee: "Alex Kim", assigneeEmployeeId: "ret-3", companyId: COMPANIES.retail },
      assigneeResolution: "employee",
    });
  });

  it("accepts a role as assignee", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await create(rt, USERS.cafeManager, { title: "Order beans", assignee: "the shift managers" });
    expect(r.ok && r.output).toMatchObject({ ticket: { assignee: "Shift Manager", assigneeEmployeeId: null }, assigneeResolution: "role" });
  });

  it("rejects people who do not work at this company (no cross-company assignment)", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    // Alex works at the retail store, not the café.
    const r = await create(rt, USERS.cafeManager, { title: "Prepare the store", assignee: "Alex" });
    expect(r).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(r.ok || r.message).toMatch(/Nobody named "Alex"/);
    expect(r.ok || r.message).toMatch(/Maya Chen/);
    expect(r.ok || r.message).not.toMatch(/Rosa|Alex Kim/);
  });

  it("rejects missing assignee, short titles, malformed / past dates and bad times", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ title: "Order supplies" }, /assignee/],
      [{ title: "x", assignee: "manager" }, /title/],
      [{ title: "Order supplies", assignee: "manager", dueDate: "Friday" }, /dueDate/],
      [{ title: "Order supplies", assignee: "manager", dueDate: "2026-02-30" }, /dueDate/],
      [{ title: "Order supplies", assignee: "manager", dueDate: "2026-11-10" }, /in the past/],
      [{ title: "Order supplies", assignee: "manager", dueTime: "9am" }, /dueTime/],
      [{ title: "Order supplies", assignee: "manager", status: "urgent" }, /status/],
    ];
    for (const [args, re] of cases) {
      const r = await create(rt, USERS.retailManager, args);
      expect(r.ok, JSON.stringify(args)).toBe(false);
      if (!r.ok) {
        expect(r.errorType).toBe("validation_error");
        expect(r.message).toMatch(re);
      }
    }
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, USERS.retailManager))).toHaveLength(0);
  });

  it("stores due date and time", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await create(rt, USERS.retailManager, { title: "Count drawer", assignee: "Rosa", dueDate: "2026-11-19", dueTime: "09:00" });
    expect(r.ok && r.output).toMatchObject({ ticket: { dueDate: "2026-11-19", dueTime: "09:00" } });
  });
});

describe("D ambiguous deadlines", () => {
  it("a vague deadline the model can't turn into a date is not saved; the model asks", async () => {
    const llm = new MockLLMClient([
      callTools(["create_ticket", { title: "Restock shelves", assignee: "Mia", dueDate: "soon" }]),
      say("When exactly should Mia finish restocking the shelves?"),
    ]);
    const rt = testRuntime(llm);
    const r = await rt.chat({ userId: USERS.retailManager, sessionId: "s", message: "Mia should restock shelves soon" });
    expect(r.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(r.reply).toMatch(/\?$/);
    expect(r.trace.some((e) => e.type === "reply_guard")).toBe(false);
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, USERS.retailManager))).toHaveLength(0);
  });
});

describe("D update_ticket: status changes and authorization", () => {
  const setup = async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const forLena = await create(rt, USERS.cafeManager, { title: "Wipe tables", assignee: "Lena" });
    const forPriya = await create(rt, USERS.cafeManager, { title: "Clean grinder", assignee: "Priya" });
    const id = (r: typeof forLena) => (r.ok ? (r.output as { ticket: { id: number } }).ticket.id : -1);
    return { rt, lenaTicket: id(forLena), priyaTicket: id(forPriya) };
  };

  it("managers can change status, assignee and due date", async () => {
    const { rt, lenaTicket } = await setup();
    const m = await toolCtx(rt, USERS.cafeManager);
    expect(await rt.registry.execute("update_ticket", { ticketId: lenaTicket, status: "in_progress" }, m)).toMatchObject({
      ok: true,
      output: { ticket: { status: "in_progress" }, previous: { status: "open" } },
    });
    const re = await rt.registry.execute("update_ticket", { ticketId: lenaTicket, assignee: "Theo", dueDate: "2026-11-21" }, m);
    expect(re.ok && re.output).toMatchObject({ ticket: { assignee: "Theo Martins", assigneeEmployeeId: "cafe-6", dueDate: "2026-11-21" } });
  });

  it("rejects an ungrounded deadline on an agent ticket update", async () => {
    const { rt, lenaTicket } = await setup();
    try {
      const m = await toolCtx(rt, USERS.cafeManager, { userMessage: "Mark Lena's table-wiping ticket done." });
      const update = { ticketId: lenaTicket, status: "done", dueDate: "2026-11-20" };
      const result = await rt.registry.execute("update_ticket", update, m);
      expect(result).toMatchObject({ ok: false, errorType: "validation_error" });
      const stored = await rt.services.tickets.getTicket(await svcCtx(rt, USERS.cafeManager), lenaTicket);
      expect(stored).toMatchObject({ status: "open", dueDate: null });

      const reschedule = await toolCtx(rt, USERS.cafeManager, { userMessage: "Move Lena's deadline to Friday." });
      await expect(rt.registry.execute("update_ticket", { ticketId: lenaTicket, dueDate: update.dueDate }, reschedule))
        .resolves.toMatchObject({ ok: true, output: { ticket: { dueDate: update.dueDate } } });
    } finally {
      rt.db.close();
    }
  });

  it("treats wildcard characters in assignee filters as literal text", async () => {
    const { rt } = await setup();
    try {
      const manager = await svcCtx(rt, USERS.cafeManager);
      await rt.services.tickets.createTicket(manager, { title: "Check signs", assignee: "% Team" });
      const tool = await toolCtx(rt, USERS.cafeManager);
      const listed = await rt.registry.execute("list_tickets", { assignee: "%" }, tool);
      expect(listed).toMatchObject({
        ok: true,
        output: { count: 1, tickets: [{ title: "Check signs", assignee: "% Team" }] },
      });
    } finally {
      rt.db.close();
    }
  });

  it("employees can update the status of their own tickets only", async () => {
    const { rt, lenaTicket, priyaTicket } = await setup();
    const lena = await toolCtx(rt, USERS.cafeEmployee);
    expect(await rt.registry.execute("update_ticket", { ticketId: lenaTicket, status: "done" }, lena)).toMatchObject({ ok: true });
    expect(await rt.registry.execute("update_ticket", { ticketId: priyaTicket, status: "done" }, lena)).toMatchObject({
      ok: false,
      errorType: "permission_denied",
    });
    expect(await rt.registry.execute("update_ticket", { ticketId: lenaTicket, assignee: "Priya" }, lena)).toMatchObject({
      ok: false,
      errorType: "permission_denied",
    });
    const priya = await rt.services.tickets.getTicket(await svcCtx(rt, USERS.cafeManager), priyaTicket);
    expect(priya?.status).toBe("open");
  });

  it("rechecks employee ownership if the assignment changes while the tool is running", async () => {
    const { rt, lenaTicket } = await setup();
    const tickets = rt.services.tickets;
    const manager = await svcCtx(rt, USERS.cafeManager);
    const lena = await toolCtx(rt, USERS.cafeEmployee);
    const getTicket = tickets.getTicket.bind(tickets);
    const spy = vi.spyOn(tickets, "getTicket").mockImplementationOnce(async (ctx, id) => {
      const snapshot = await getTicket(ctx, id);
      await tickets.updateTicket(manager, { ticketId: id, assignee: "manager" });
      return snapshot;
    });

    try {
      const result = await rt.registry.execute("update_ticket", { ticketId: lenaTicket, status: "done" }, lena);
      expect(result).toMatchObject({ ok: false, errorType: "permission_denied" });
      expect(await getTicket(manager, lenaTicket)).toMatchObject({ status: "open", assignee: "manager" });
    } finally {
      spy.mockRestore();
    }
  });

  it("another company cannot see or modify the ticket (reported as not found)", async () => {
    const { rt, lenaTicket } = await setup();
    const r = await rt.registry.execute("update_ticket", { ticketId: lenaTicket, status: "done" }, await toolCtx(rt, USERS.retailManager));
    expect(r).toMatchObject({ ok: false, errorType: "not_found" });
    expect((await rt.services.tickets.getTicket(await svcCtx(rt, USERS.cafeManager), lenaTicket))?.status).toBe("open");
  });

  it("requires at least one change and a ticket id", async () => {
    const { rt } = await setup();
    const m = await toolCtx(rt, USERS.cafeManager);
    expect(await rt.registry.execute("update_ticket", { ticketId: 1 }, m)).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(await rt.registry.execute("update_ticket", { status: "done" }, m)).toMatchObject({ ok: false, errorType: "validation_error" });
  });
});

describe("D duplicates from retries", () => {
  it("the model calling create_ticket twice in one turn yields one ticket", async () => {
    const args = { title: "Order napkins", assignee: "Maya" };
    const rt = testRuntime(new MockLLMClient([callTools(["create_ticket", args]), callTools(["create_ticket", args]), say("Created ticket #1.")]));
    const r = await rt.chat({ userId: USERS.cafeManager, sessionId: "s", message: "Ask Maya to order napkins" });
    expect(r.toolResults.map((t) => (t.output as { deduplicated: boolean }).deduplicated)).toEqual([false, true]);
    expect(await rt.services.tickets.listTickets(await svcCtx(rt, USERS.cafeManager))).toHaveLength(1);
  });
});

describe("D grounding guard on titles (agent calls only)", () => {
  it("rejects a title the user never mentioned", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const ctx = await toolCtx(rt, USERS.cafeManager, {
      userMessage: "Create a task.",
      lastAssistantMessage: "Ticket #1 has been created for the manager to order inventory.",
    });
    const r = await rt.registry.execute("create_ticket", { title: "Order inventory", assignee: "manager" }, ctx);
    expect(r).toMatchObject({ ok: false, errorType: "validation_error" });
    if (!r.ok) expect(JSON.parse(r.modelContent).message).toMatch(/Ask the user/);
  });

  it("accepts titles grounded in the request or in the agent's clarification question", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const cases: [string, string, string?][] = [
      ["Restock napkins", "Jordan should restock the napkin bins tomorrow."],
      ["Deep-clean espresso machine", "Create a task for Priya to deep cleaning the espresso machine"],
      ["Fix leaking sink", "Sam.", "Sure. Who should fix the leaking sink?"],
    ];
    for (const [title, msg, last] of cases) {
      const ctx = await toolCtx(rt, USERS.cafeManager, { userMessage: msg, lastAssistantMessage: last });
      const r = await rt.registry.execute("create_ticket", { title, assignee: "Jordan" }, ctx);
      expect(r.ok, title).toBe(true);
    }
  });

  it("does not apply to direct calls", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    expect((await create(rt, USERS.cafeManager, { title: "Anything", assignee: "Jordan" })).ok).toBe(true);
  });
});

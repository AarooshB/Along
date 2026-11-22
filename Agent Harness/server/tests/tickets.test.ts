import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/local/db";
import { SqliteTicketService } from "../src/local/sqliteTicketService";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { FIXED_NOW, testRuntime } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("SqliteTicketService", () => {
  it("creates tickets with all fields and sensible defaults", async () => {
    const svc = new SqliteTicketService(openDatabase(":memory:"), () => FIXED_NOW);
    const t = await svc.createTicket({ title: "Order supplies", assignee: "manager", dueDate: "2026-11-20" });
    expect(t).toEqual({
      id: 1,
      title: "Order supplies",
      description: "",
      assignee: "manager",
      dueDate: "2026-11-20",
      status: "open",
      createdAt: FIXED_NOW.toISOString(),
    });
    const noDue = await svc.createTicket({ title: "Clean espresso machine", assignee: "Jordan" });
    expect(noDue.dueDate).toBeNull();
    expect(noDue.id).toBe(2);
  });

  it("persists tickets to disk across database reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
    dirs.push(dir);
    const path = join(dir, "tickets.db");

    const db1 = openDatabase(path);
    await new SqliteTicketService(db1).createTicket({
      title: "Order inventory",
      description: "Weekly order",
      assignee: "manager",
    });
    db1.close();

    const db2 = openDatabase(path);
    const tickets = await new SqliteTicketService(db2).listTickets();
    db2.close();
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({ title: "Order inventory", description: "Weekly order", assignee: "manager" });
  });

  it("lists newest first, with status / assignee (case-insensitive) filters and limit", async () => {
    const svc = new SqliteTicketService(openDatabase(":memory:"));
    await svc.createTicket({ title: "One", assignee: "Manager" });
    await svc.createTicket({ title: "Two", assignee: "Priya", status: "done" });
    await svc.createTicket({ title: "Three", assignee: "manager" });
    expect((await svc.listTickets()).map((t) => t.title)).toEqual(["Three", "Two", "One"]);
    expect((await svc.listTickets({ assignee: "MANAGER" })).map((t) => t.title)).toEqual(["Three", "One"]);
    expect((await svc.listTickets({ status: "done" })).map((t) => t.title)).toEqual(["Two"]);
    expect(await svc.listTickets({ limit: 1 })).toHaveLength(1);
  });
});

describe("ticket tools (validation + persistence through the registry)", () => {
  const ctx = { sessionId: "t", now: FIXED_NOW };

  it("create_ticket validates and saves; list_tickets retrieves", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const created = await rt.registry.execute(
      "create_ticket",
      { title: "Order supplies", assignee: "manager", dueDate: "2026-11-20" },
      ctx,
    );
    expect(created.ok).toBe(true);
    const listed = await rt.registry.execute("list_tickets", {}, ctx);
    expect(listed.ok && listed.output).toMatchObject({ count: 1, tickets: [{ title: "Order supplies" }] });
  });

  it("rejects missing assignee, too-short titles, bad dates and bad statuses", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const cases: [unknown, string][] = [
      [{ title: "Order supplies" }, "assignee"],
      [{ title: "x", assignee: "manager" }, "title"],
      [{ title: "Order supplies", assignee: "manager", dueDate: "Friday" }, "dueDate"],
      [{ title: "Order supplies", assignee: "manager", dueDate: "2026-02-30" }, "dueDate"],
      [{ title: "Order supplies", assignee: "manager", status: "urgent" }, "status"],
    ];
    for (const [args, field] of cases) {
      const r = await rt.registry.execute("create_ticket", args, ctx);
      expect(r.ok, JSON.stringify(args)).toBe(false);
      if (!r.ok) {
        expect(r.errorType).toBe("validation_error");
        expect(r.issues?.some((i) => i.path === field)).toBe(true);
      }
    }
    expect(await rt.services.tickets.listTickets()).toHaveLength(0);
  });
});

describe("create_ticket grounding guard (agent calls only)", () => {
  const convo = (userMessage: string, lastAssistantMessage?: string) => ({
    sessionId: "g",
    now: FIXED_NOW,
    conversation: { userMessage, lastAssistantMessage },
  });

  it("rejects a title the user never mentioned, as a validation error the model can act on", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute(
      "create_ticket",
      { title: "Order inventory", assignee: "manager" },
      convo("Create a task.", "Ticket #1 has been created for the manager to order inventory."),
    );
    expect(r).toMatchObject({ ok: false, errorType: "validation_error" });
    if (!r.ok) expect(JSON.parse(r.modelContent).message).toMatch(/Ask the user/);
    expect(await rt.services.tickets.listTickets()).toHaveLength(0);
  });

  it("accepts titles grounded in the request (including plural/inflected words)", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const ok = [
      ["Restock napkins", "Jordan should restock the napkin bins tomorrow."],
      ["Deep-clean espresso machine", "Create a task for Priya to deep cleaning the espresso machine"],
    ];
    for (const [title, msg] of ok) {
      const r = await rt.registry.execute("create_ticket", { title, assignee: "x" }, convo(msg));
      expect(r.ok, title).toBe(true);
    }
  });

  it("accepts a title from the agent's own clarification question", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute(
      "create_ticket",
      { title: "Fix leaking sink", assignee: "Sam" },
      convo("Sam.", "Sure. Who should fix the leaking sink?"),
    );
    expect(r.ok).toBe(true);
  });

  it("does not apply to direct (non-agent) calls", async () => {
    const rt = testRuntime(new MockLLMClient([]));
    const r = await rt.registry.execute("create_ticket", { title: "Anything", assignee: "x" }, { sessionId: "d", now: FIXED_NOW });
    expect(r.ok).toBe(true);
  });
});

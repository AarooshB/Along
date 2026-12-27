import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, ToolRegistry } from "../src/harness/toolRegistry";
import { MockLLMClient } from "../src/llm/mockLlmClient";
import { FIXED_NOW, testRuntime } from "./helpers";

const ctx = {
  sessionId: "test",
  now: FIXED_NOW,
  actor: { userId: "u1", companyId: "c1", role: "manager", displayName: "Test" },
  source: "agent" as const,
};

function makeRegistry() {
  const calls: unknown[] = [];
  const registry = new ToolRegistry();
  registry.register(
    defineTool({
      name: "add",
      description: "Add two numbers",
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: (input) => {
        calls.push(input);
        return { sum: input.a + input.b };
      },
    }),
  );
  registry.register(
    defineTool({
      name: "boom",
      description: "Always fails",
      inputSchema: z.object({}),
      execute: () => {
        throw new Error("disk on fire");
      },
    }),
  );
  registry.register(
    defineTool({
      name: "summarized",
      description: "Has a custom model formatter",
      inputSchema: z.object({}),
      execute: () => ({ big: "x".repeat(1000) }),
      formatForModel: () => "short summary",
    }),
  );
  return { registry, calls };
}

describe("ToolRegistry: registration", () => {
  it("registers tools and exposes JSON-schema definitions for the LLM", () => {
    const { registry } = makeRegistry();
    expect(registry.names()).toEqual(["add", "boom", "summarized"]);
    const add = registry.toLLMTools().find((t) => t.name === "add")!;
    expect(add.description).toBe("Add two numbers");
    expect(add.parameters).toMatchObject({
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    });
    expect(add.parameters).not.toHaveProperty("$schema");
  });

  it("rejects duplicate and invalid tool names", () => {
    const { registry } = makeRegistry();
    const dup = defineTool({ name: "add", description: "", inputSchema: z.object({}), execute: () => 1 });
    expect(() => registry.register(dup)).toThrow(/already registered/);
    const bad = defineTool({ name: "bad name!", description: "", inputSchema: z.object({}), execute: () => 1 });
    expect(() => registry.register(bad)).toThrow(/Invalid tool name/);
  });

  it("allows replacing a tool (e.g. swapping a local implementation for an engine client)", async () => {
    const { registry } = makeRegistry();
    registry.replace(
      defineTool({
        name: "add",
        description: "Remote add",
        inputSchema: z.object({ a: z.number(), b: z.number() }),
        execute: () => ({ sum: 42 }),
      }),
    );
    const r = await registry.execute("add", { a: 1, b: 1 }, ctx);
    expect(r.ok && r.output).toEqual({ sum: 42 });
  });

  it("registers the default business tools with sensible schemas", () => {
    const rt = testRuntime(new MockLLMClient([]));
    expect(rt.registry.names().sort()).toEqual(
      [
        // Optional tools: utilities, and web tools over the offline fixture web (helpers.testRuntime).
        "calculate",
        "date_time",
        "research",
        "web_fetch",
        "web_search",
        "create_ticket",
        "generate_schedule",
        "get_company_profile",
        "get_schedule",
        "list_tickets",
        "message_person",
        "schedule_from_messages",
        "schedule_from_staff_texts",
        "search_memory",
        "update_company_profile",
        "update_ticket",
        "validate_schedule",
      ].sort(),
    );
    const create = rt.registry.toLLMTools().find((t) => t.name === "create_ticket")!;
    expect((create.parameters as { required: string[] }).required.sort()).toEqual(["assignee", "title"]);
    const schedule = rt.registry.toLLMTools().find((t) => t.name === "generate_schedule")!;
    // Everything optional, so the model can call it with {} for "next week".
    expect((schedule.parameters as { required?: string[] }).required ?? []).toEqual([]);
    // The model never sees roster/shift fields, so it cannot invent staff.
    expect(Object.keys((schedule.parameters as { properties: object }).properties).sort()).toEqual([
      "availabilityLimits",
      "periodEnd",
      "unavailability",
      "weekStart",
    ]);
    // No tool exposes a companyId argument.
    for (const t of rt.registry.toLLMTools()) {
      expect(JSON.stringify(t.parameters)).not.toMatch(/companyId|company_id/);
    }
  });
});

describe("ToolRegistry: dispatch", () => {
  it("validates arguments and dispatches to the right tool", async () => {
    const { registry, calls } = makeRegistry();
    const r = await registry.execute("add", { a: 2, b: 3 }, ctx);
    expect(r).toMatchObject({ ok: true, tool: "add", output: { sum: 5 }, modelContent: '{"sum":5}' });
    expect(calls).toEqual([{ a: 2, b: 3 }]);
  });

  it("accepts arguments encoded as a JSON string, and null as no arguments", async () => {
    const { registry } = makeRegistry();
    const r = await registry.execute("add", '{"a":1,"b":1}', ctx);
    expect(r.ok && r.output).toEqual({ sum: 2 });
    const r2 = await registry.execute("summarized", null, ctx);
    expect(r2.ok).toBe(true);
  });

  it("returns a structured validation error (without executing) for invalid arguments", async () => {
    const { registry, calls } = makeRegistry();
    const r = await registry.execute("add", { a: "two" }, ctx);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errorType).toBe("validation_error");
    expect(r.issues?.map((i) => i.path).sort()).toEqual(["a", "b"]);
    expect(JSON.parse(r.modelContent)).toMatchObject({ error: "validation_error" });
    expect(calls).toHaveLength(0);
  });

  it("returns unknown_tool listing the available tools", async () => {
    const { registry } = makeRegistry();
    const r = await registry.execute("delete_everything", {}, ctx);
    expect(r).toMatchObject({ ok: false, errorType: "unknown_tool" });
    if (!r.ok) expect(r.message).toContain("add, boom, summarized");
  });

  it("turns a thrown exception into an execution_error instead of crashing", async () => {
    const { registry } = makeRegistry();
    const r = await registry.execute("boom", {}, ctx);
    expect(r).toMatchObject({ ok: false, errorType: "execution_error" });
    if (!r.ok) expect(r.message).toContain("disk on fire");
  });

  it("uses formatForModel for the model while keeping the full output", async () => {
    const { registry } = makeRegistry();
    const r = await registry.execute("summarized", {}, ctx);
    expect(r.ok && r.modelContent).toBe("short summary");
    expect(r.ok && (r.output as { big: string }).big).toHaveLength(1000);
  });
});

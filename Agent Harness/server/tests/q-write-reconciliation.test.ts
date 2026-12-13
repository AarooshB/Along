import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentHarness } from "../src/harness/agent";
import { SqliteExecutionLedger } from "../src/harness/executionLedger";
import { defineTool, ToolRegistry } from "../src/harness/toolRegistry";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";

const actor = { companyId: "crunch-tutor", userId: "crunch-manager", role: "manager", displayName: "Manager" } as const;
const row = z.strictObject({ student: z.string() });

/**
 * A row store whose provider can fail after (or before) the write lands, the way a network
 * timeout leaves the client unsure. `recover` looks the write up by its operation key.
 */
function rowTool(failure: "after_write" | "before_write", withRecover = true) {
  const rows: Array<{ key: string; student: string }> = [];
  let calls = 0;
  const tool = defineTool({
    name: "add_student_row", description: "Add a student row.", inputSchema: row, outputSchema: row,
    metadata: { business: true, category: "spreadsheets", access: "business_write", effect: "local_write" },
    intent: (text) => /\badd\b/i.test(text),
    execute(input, ctx) {
      calls += 1;
      if (calls === 1 && failure === "before_write") throw new Error("socket hang up");
      rows.push({ key: ctx.operationKey!, student: input.student });
      if (calls === 1) throw new Error("socket hang up");
      return input;
    },
    verify: (input, _out, ctx) => rows.some((r) => r.key === ctx.operationKey && r.student === input.student)
      ? { status: "verified", evidence: { summary: `Added ${input.student}.` } }
      : { status: "failed", evidence: { summary: "Row not found." } },
    ...(withRecover ? { recover: (input: z.infer<typeof row>, ctx: { operationKey?: string }) =>
      rows.some((r) => r.key === ctx.operationKey) ? input : undefined } : {}),
  });
  return { tool, rows, calls: () => calls };
}

async function twoTurns(failure: "after_write" | "before_write", withRecover = true, ledger?: SqliteExecutionLedger) {
  const probe = rowTool(failure, withRecover);
  const registry = new ToolRegistry(ledger ? { ledger } : {});
  registry.register(probe.tool);
  const llm = new MockLLMClient([
    callTools(["add_student_row", { student: "Priya" }]), say("I'm not sure it saved."),
    callTools(["add_student_row", { student: "Priya" }]), say("Done."),
  ]);
  const harness = new AgentHarness({ llm, registry, buildContext: "You help the manager." });
  const first = await harness.handleMessage({ actor, sessionId: "s", text: "Add Priya to the tracker" });
  const second = await harness.handleMessage({ actor, sessionId: "s", text: "Try again: add Priya to the tracker" });
  return { first, second, ...probe };
}

describe("cross-turn write reconciliation", () => {
  it("does not re-run an uncertain write that had applied; it reports the earlier result", async () => {
    const { first, second, rows, calls } = await twoTurns("after_write");
    expect(first.toolResults[0].status).toBe("uncertain");
    expect(calls()).toBe(1);
    expect(rows).toHaveLength(1);
    expect(second.toolResults[0]).toMatchObject({ ok: true, status: "succeeded", replayed: true, reconciled: "already_applied" });
  });

  it("runs the write once more when the earlier attempt is confirmed not to have applied", async () => {
    const { first, second, rows, calls } = await twoTurns("before_write");
    expect(first.toolResults[0].status).toBe("uncertain");
    expect(calls()).toBe(2);
    expect(rows).toHaveLength(1);
    expect(second.toolResults[0]).toMatchObject({ ok: true, status: "succeeded" });
    expect(second.toolResults[0].reconciled).toBeUndefined();
  });

  it("stays uncertain without executing when the tool cannot look the earlier write up", async () => {
    const { second, rows, calls } = await twoTurns("after_write", false);
    expect(calls()).toBe(1);
    expect(rows).toHaveLength(1);
    expect(second.toolResults[0]).toMatchObject({ ok: false, status: "uncertain", reconciled: "unknown" });
    expect(second.reply).not.toMatch(/^Done/);
  });

  it("reconciles through the SQLite ledger and upgrades an older ledger table in place", async () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE tool_executions (operation_key TEXT PRIMARY KEY, payload_digest TEXT NOT NULL, result TEXT, recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    db.prepare("INSERT INTO tool_executions (operation_key, payload_digest) VALUES ('legacy', 'x')").run();
    const ledger = new SqliteExecutionLedger(db);
    const { second, rows, calls } = await twoTurns("after_write", true, ledger);
    expect(calls()).toBe(1);
    expect(rows).toHaveLength(1);
    expect(second.toolResults[0]).toMatchObject({ reconciled: "already_applied" });
    expect(ledger.reserve("legacy", "x")).toEqual({ state: "pending" });
  });

  it("a different payload is a different operation and runs normally", async () => {
    const probe = rowTool("after_write");
    const registry = new ToolRegistry();
    registry.register(probe.tool);
    const llm = new MockLLMClient([
      callTools(["add_student_row", { student: "Priya" }]), say("Unsure."),
      callTools(["add_student_row", { student: "Marco" }]), say("Added Marco."),
    ]);
    const harness = new AgentHarness({ llm, registry, buildContext: "x" });
    await harness.handleMessage({ actor, sessionId: "s", text: "Add Priya to the tracker" });
    const second = await harness.handleMessage({ actor, sessionId: "s", text: "Add Marco to the tracker" });
    expect(probe.calls()).toBe(2);
    expect(second.toolResults[0]).toMatchObject({ ok: true });
    expect(second.toolResults[0].reconciled).toBeUndefined();
  });
});

describe("turn usage accounting", () => {
  it("sums model calls, provider tokens and offered tools from the trace", async () => {
    const probe = rowTool("before_write");
    const registry = new ToolRegistry();
    registry.register(probe.tool);
    const withTokens = (r: ReturnType<typeof say>, p: number, o: number) => ({ ...r, meta: { promptTokens: p, outputTokens: o } });
    const llm = new MockLLMClient([withTokens(callTools(["add_student_row", { student: "Ana" }]), 900, 20), withTokens(say("Unsure."), 1000, 8)]);
    const harness = new AgentHarness({ llm, registry, buildContext: "x", promptBudgetBytes: 50_000 });
    const result = await harness.handleMessage({ actor, sessionId: "u", text: "Add Ana to the tracker" });
    expect(result.usage).toMatchObject({ modelCalls: 2, promptTokens: 1900, outputTokens: 28, toolCalls: 1, toolsOfferedPerCall: 1 });
    expect(result.usage!.maxPromptBytes).toBeGreaterThan(0);
  });
});

describe("coarse reconciliation key (live R17)", () => {
  it("does not save a reworded retry twice after an uncertain document write", async () => {
    const saved: Array<{ key: string; title: string; body: string }> = [];
    let calls = 0;
    const doc = z.strictObject({ title: z.string(), body: z.string() });
    const registry = new ToolRegistry();
    registry.register(defineTool({
      name: "save_doc", description: "Save a document.", inputSchema: doc, outputSchema: doc,
      metadata: { business: true, category: "documents", access: "draft", effect: "local_draft" },
      intent: (t) => /\bcreate\b/i.test(t),
      execute(input, ctx) {
        saved.push({ key: ctx.operationKey!, ...input });
        if (++calls === 1) throw new Error("connection reset after write");
        return input;
      },
      verify: (input, _o, ctx) => saved.some((d) => d.key === ctx.operationKey && d.body === input.body)
        ? { status: "verified", evidence: { summary: `Saved ${input.title}.` } }
        : { status: "failed", evidence: { summary: "Content differs." } },
      recover: (_input, ctx) => { const d = saved.find((x) => x.key === ctx.operationKey); return d && { title: d.title, body: d.body }; },
      reconcileKey: (input) => input.title.toLowerCase(),
    }));
    const llm = new MockLLMClient([
      callTools(["save_doc", { title: "Holiday hours", body: "Closed Dec 24 - Jan 1." }]), say("Not sure."),
      callTools(["save_doc", { title: "Holiday Hours", body: "We are closed from December 24 through January 1." }]), say("Saved."),
    ]);
    const harness = new AgentHarness({ llm, registry, buildContext: "x" });
    await harness.handleMessage({ actor, sessionId: "d", text: "Create the Holiday hours document" });
    const retry = await harness.handleMessage({ actor, sessionId: "d", text: "That failed, create the Holiday hours document again" });
    expect(saved).toHaveLength(1);
    expect(retry.toolResults[0]).toMatchObject({ ok: false, errorType: "conflict", reconciled: "already_applied" });
    expect(retry.reply).toMatch(/already saved/);
  });
});

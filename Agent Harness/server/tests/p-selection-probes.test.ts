import { describe, expect, it } from "vitest";
import { z } from "zod";
import { config } from "../src/config";
import { MockEmailProvider } from "../src/business/email";
import { defineTool, ToolRegistry } from "../src/harness/toolRegistry";
import { contentTerms } from "../src/harness/probeTerms";
import { requestedWrite } from "../src/harness/toolSelection";
import type { LLMRequest } from "../src/harness/types";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import { testRuntime, toolCtx, USERS } from "./helpers";

const manager = { companyId: "crunch-tutor", userId: "crunch-manager", role: "manager", displayName: "Manager" } as const;

function business() {
  const llm = new MockLLMClient([say("ok")]);
  const rt = testRuntime(llm, { config: { business: { ...config.business, enabled: true, email: "mock", browser: "off" } } });
  return { rt, llm };
}

async function upload(rt: ReturnType<typeof business>["rt"], name: string, content: string) {
  const actor = await rt.resolveActor(USERS.crunchManager);
  const { workspace, files } = rt.business!;
  const prepared = await files.prepare(name, Buffer.from(content));
  rt.db.transaction(() => {
    const ref = workspace.put(actor, { name, bytes: Buffer.from(content), mimeType: prepared.mimeType, kind: "upload" });
    files.commitIndex(actor, ref.id, prepared);
  }).immediate();
  return actor;
}

const offered = (req: LLMRequest | undefined) => (req?.tools ?? []).map((t) => t.name);

describe("data-aware tool selection", () => {
  it("offers sheet_query when a payments column matches a request with no spreadsheet words", async () => {
    const { rt, llm } = business();
    const actor = await upload(rt, "Student Payments.csv", "Student,Status,Tuition\nAvery,unpaid,125");
    await rt.harness.handleMessage({ sessionId: "probe-sheet", actor, text: "Who's behind on tuition?" });
    expect(offered(llm.requests[0])).toContain("sheet_query");
    expect(offered(llm.requests[0])).not.toContain("sheet_append");
  });

  it("offers email_search when a sender in the mailbox is named", async () => {
    const { rt, llm } = business();
    const actor = await rt.resolveActor(USERS.crunchManager);
    (rt.business!.email as MockEmailProvider).seed(actor.companyId, [{
      id: "m1", threadId: "t1", from: "dana.lee@example.test", to: ["desk@example.test"], subject: "Open house",
      body: "What time?", receivedAt: "2026-11-17T15:00:00.000Z", attachments: [],
    }]);
    await rt.harness.handleMessage({ sessionId: "probe-mail", actor, text: "Has anyone asked about the open house?" });
    expect(offered(llm.requests[0])).toContain("email_search");
  });

  it("never reads another tenant's data to decide selection", async () => {
    const { rt, llm } = business();
    await upload(rt, "Student Payments.csv", "Student,Status,Tuition\nAvery,unpaid,125");
    const other = await rt.resolveActor(USERS.tutoringManager);
    await rt.harness.handleMessage({ sessionId: "probe-tenant", actor: other, text: "Who's behind on tuition?" });
    expect(offered(llm.requests[0])).not.toContain("sheet_query");
  });

  it("treats a throwing or slow probe as no evidence and keeps the turn going", async () => {
    const registry = new ToolRegistry();
    const read = (name: string) => defineTool({
      name, description: name, inputSchema: z.strictObject({}), outputSchema: z.null(), execute: () => null,
      metadata: { business: true, category: "files", access: "internal_read", effect: "none" },
    });
    registry.register(read("probe_throws")).register(read("probe_slow")).register(read("probe_hit"));
    registry.addProbe("probe_throws", () => { throw new Error("provider down"); });
    registry.addProbe("probe_slow", () => new Promise((resolve) => setTimeout(() => resolve(true), 1_000)));
    registry.addProbe("probe_hit", () => true);
    const started = performance.now();
    const hits = await registry.probe(["probe_throws", "probe_slow", "probe_hit"], "anything", manager, 50);
    expect([...hits]).toEqual(["probe_hit"]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("refuses probes on write tools", () => {
    const registry = new ToolRegistry();
    registry.register(defineTool({
      name: "w", description: "w", inputSchema: z.strictObject({}), execute: () => null, mutating: true,
    }));
    expect(() => registry.addProbe("w", () => true)).toThrow(/read tools/);
  });

  it("extracts singular content terms without generic request words", () => {
    expect(contentTerms("What did the Garcias' email say about Saturday sessions?")).toEqual(["garcia", "email", "saturday", "session"]);
  });
});

describe("write intent clauses", () => {
  it.each([
    ["write a one page parent letter about the monday closure as a word doc", false],
    ["draft a PDF note for the front desk", false],
    ["write a letter as a Word document and draft an email to pat@example.test", true],
  ] as const)("offers only the requested outputs for %s", async (text, email) => {
    const { rt, llm } = business();
    const actor = await rt.resolveActor(USERS.crunchManager);
    await rt.harness.handleMessage({ sessionId: "document", actor, text });
    const tools = offered(llm.requests[0]);
    expect(tools).toContain("create_document");
    expect(tools.includes("email_draft")).toBe(email);
  });

  const draft = (t: string) => /\b(?:let|tell)\b[^.!?]{1,40}\bby email\b/i.test(t);
  it("keeps honorific abbreviations inside one clause", () => {
    expect(requestedWrite("Let Mr. Ahmed know by email that his invoice is ready", draft)).toBe(true);
  });
  it("does not treat the user's own future plans as a request", () => {
    const doc = (t: string) => /\bwrite\b/i.test(t) && /\breport\b/i.test(t);
    expect(requestedWrite("I'll write the report myself later", doc)).toBe(false);
    expect(requestedWrite("Please write the report", doc)).toBe(true);
  });
});

describe("provider health", () => {
  it("reports every provider's capabilities and isolates a failing health check", async () => {
    const { businessHealth } = await import("../src/business");
    const { rt } = business();
    rt.business!.email!.health = async () => { throw new Error("mailbox offline"); };
    const report = await businessHealth(rt.business!);
    expect(report.documents).toMatchObject({ ok: true });
    expect(report.spreadsheets).toMatchObject({ ok: true, capabilities: expect.arrayContaining(["query", "append"]) });
    expect(report.email).toEqual({ ok: false, detail: "mailbox offline" });
    expect(report.browser).toMatchObject({ ok: false });
  });
});

describe("held-out live failures (R04, R05)", () => {
  it("keeps a clause whole across the dots of an email address (live R05)", () => {
    const draft = (t: string) => /\bshoot\b[^!?\n]{0,80}?\ba quick note\b/i.test(t);
    expect(requestedWrite("Shoot Raj Patel (raj.patel@example.test) a quick note that Thursday's session is still on.", draft)).toBe(true);
  });

  it("offers email_draft when the user supplies the recipient's address (live R05)", async () => {
    const { rt, llm } = business();
    const actor = await rt.resolveActor(USERS.crunchManager);
    await rt.harness.handleMessage({ sessionId: "r05", actor, text: "Shoot Raj Patel (raj.patel@example.test) a quick note that Thursday's session is still on." });
    expect(offered(llm.requests[0])).toContain("email_draft");
  });

  it("reads the one uploaded file the request names before the model answers (live R04)", async () => {
    const { rt, llm } = business();
    const actor = await upload(rt, "Employee Handbook.txt", "Sick days: tutors get five paid sick days a year.\nDress code: business casual.");
    const result = await rt.harness.handleMessage({ sessionId: "r04", actor, text: "What does our employee handbook say about sick days?" });
    expect(result.trace.find((e) => e.type === "pre_route")).toMatchObject({ tools: ["file_read"] });
    expect(result.toolResults[0]).toMatchObject({ tool: "file_read", ok: true, input: { fileId: "Employee Handbook.txt", query: "sick" } });
    expect(llm.requests[0].messages.some((m) => m.role === "tool" && /five paid sick days/.test(m.content))).toBe(true);
  });

  it("searches across files instead of guessing one when several match the name (live R13)", async () => {
    const { rt } = business();
    await upload(rt, "Rates memo September.txt", "Individual tutoring is $50 per hour.");
    const actor = await upload(rt, "Rates memo November.txt", "Starting November 1, individual tutoring is $55 per hour.");
    const result = await rt.harness.handleMessage({ sessionId: "r13", actor, text: "What do our rate memos say about individual tutoring?" });
    expect(result.trace.find((e) => e.type === "pre_route")).toMatchObject({ tools: ["file_search"] });
    const excerpts = JSON.stringify(result.toolResults[0].output);
    expect(excerpts).toContain("$50");
    expect(excerpts).toContain("$55");
  });

  it("searches the mailbox for a named sender, never for a name that only appears in bodies (live R09)", async () => {
    const { rt } = business();
    const actor = await rt.resolveActor(USERS.crunchManager);
    (rt.business!.email as MockEmailProvider).seed(actor.companyId, [{
      id: "lease-1", threadId: "t", from: "landlord@example.test", to: ["desk@example.test"], subject: "Lease renewal",
      body: "Your lease renews January 15. Say hi to Jordan.", receivedAt: "2026-11-17T15:00:00.000Z", attachments: [],
    }]);
    const named = await rt.harness.handleMessage({ sessionId: "r09a", actor, text: "What did the landlord say about the lease?" });
    expect(named.toolResults[0]).toMatchObject({ tool: "email_search", ok: true, input: { query: "landlord" } });
    const body = await rt.harness.handleMessage({ sessionId: "r09b", actor, text: "Is Jordan working Saturday?" });
    expect(body.trace.some((e) => e.type === "pre_route")).toBe(false);
  });
});

describe("sheet_query reference resolution (live R01, R08)", () => {
  const payments = "Student,Status,Date,Amount\nAvery,unpaid,2026-11-03,125\nBlair,paid,2026-11-05,420\nDevon,unpaid,2026-11-13,275";
  async function query(args: Record<string, unknown>, content = payments, name = "Student Payments.csv") {
    const { rt } = business();
    await upload(rt, name, content);
    return rt.registry.execute("sheet_query", args, await toolCtx(rt, USERS.crunchManager, { source: "agent" }));
  }

  it("ignores a guessed tab name on a single-tab CSV and sums the only numeric column for 'total'", async () => {
    const result = await query({ workbook: "Cafe Sales.csv", tab: "Sales", metrics: [{ column: "total", op: "sum" }] },
      "Date,Amount\n2026-11-01,350\n2026-11-10,515", "Cafe Sales.csv");
    expect(result).toMatchObject({ ok: true, output: { aggregates: [{ column: "Amount", op: "sum", value: 865 }], resolvedColumns: { total: "Amount" } } });
    expect(result.ok && result.modelContent).toContain("resolvedColumns");
  });

  it("maps snake_case guesses onto real headers by word overlap", async () => {
    const result = await query({
      workbook: "Student Payments.csv", tab: "Payments", select: ["student_name", "amount_due"],
      filters: [{ column: "status", op: "eq", value: "unpaid" }], metrics: [{ column: "amount_due", op: "sum" }],
    });
    expect(result).toMatchObject({ ok: true, output: { matches: 2, aggregates: [{ value: 400 }],
      resolvedColumns: { student_name: "Student", amount_due: "Amount" } } });
  });

  it("still refuses a column that is not in the sheet (held-out R16)", async () => {
    const result = await query({ workbook: "Student Payments.csv", select: ["Attendance"] });
    expect(result).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(!result.ok && result.message).toMatch(/Attendance is missing/);
  });

  it("refuses an ambiguous overlap instead of guessing", async () => {
    const result = await query({ workbook: "Fees.csv", metrics: [{ column: "fee", op: "sum" }] },
      "Student,Late fee,Session fee\nAvery,10,60", "Fees.csv");
    expect(result).toMatchObject({ ok: false, errorType: "validation_error" });
  });
});

describe("evidence-based source preference (live R09)", () => {
  it("offers the mailbox and defers files when only the mailbox mentions the landlord", async () => {
    const { rt, llm } = business();
    const actor = await rt.resolveActor(USERS.crunchManager);
    (rt.business!.email as MockEmailProvider).seed(actor.companyId, [{
      id: "lease-1", threadId: "t", from: "landlord@example.test", to: ["desk@example.test"], subject: "Lease renewal",
      body: "Your lease renews on January 15.", receivedAt: "2026-11-17T15:00:00.000Z", attachments: [],
    }]);
    const result = await rt.harness.handleMessage({ sessionId: "r09", actor, text: "What did the landlord say about the lease? Save the key points as a short memo." });
    const tools = offered(llm.requests[0]);
    expect(tools).toEqual(expect.arrayContaining(["email_search", "create_document"]));
    expect(tools).not.toContain("file_search");
    expect(result.trace.find((e) => e.type === "context")).toMatchObject({ info: { probedTools: ["email_search"] } });
  });
});

describe("summaries are reads unless a document is asked for (live R20)", () => {
  it("does not offer create_document for 'summarize the notice'", async () => {
    const { rt, llm } = business();
    const actor = await rt.resolveActor(USERS.crunchManager);
    await rt.harness.handleMessage({ sessionId: "r20", actor, text: "Summarize the building notice from the landlord." });
    expect(offered(llm.requests[0])).not.toContain("create_document");
  });
  it("still offers it for 'summarize ... into a report'", async () => {
    const { rt, llm } = business();
    const actor = await rt.resolveActor(USERS.crunchManager);
    await rt.harness.handleMessage({ sessionId: "r20b", actor, text: "Summarize the unpaid tuition into a report for me" });
    expect(offered(llm.requests[0])).toContain("create_document");
  });
});

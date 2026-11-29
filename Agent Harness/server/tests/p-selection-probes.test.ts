import { describe, expect, it } from "vitest";
import { z } from "zod";
import { config } from "../src/config";
import { MockEmailProvider } from "../src/business/email";
import { defineTool, ToolRegistry } from "../src/harness/toolRegistry";
import { contentTerms } from "../src/harness/probeTerms";
import { requestedWrite } from "../src/harness/toolSelection";
import type { LLMRequest } from "../src/harness/types";
import { MockLLMClient, say } from "../src/llm/mockLlmClient";
import { testRuntime, USERS } from "./helpers";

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

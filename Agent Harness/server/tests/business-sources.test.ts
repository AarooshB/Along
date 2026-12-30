import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config";
import { MockEmailProvider } from "../src/business/email";
import { callTools, MockLLMClient, say, type ScriptStep } from "../src/llm/mockLlmClient";
import { offerResearch, offerWebFetch, offerWebSearchFollowUp, routeExternal } from "../src/tools/externalRouting";
import { testRuntime, toolCtx, USERS, type TestRuntime } from "./helpers";

const payments = "Name,Status,Amount\nAvery,unpaid,125\nBlair,paid,300\nCarol,paid,5\nDevon,unpaid,275";
const address = "billing@example.test";
const request = "Figure out how much is still outstanding and draft an email to " + address + " with the total.";
const draft = (body: string) => ({ to: [address], subject: "Balance", body });
let rt: TestRuntime;
afterEach(() => rt?.db.close());

async function setup(steps: ScriptStep[] = [], data?: string) {
  const llm = new MockLLMClient([...steps, say("ok")]);
  rt = testRuntime(llm, { config: { business: { ...config.business, enabled: true, email: "mock", browser: "off" } } });
  const actor = await rt.resolveActor(USERS.crunchManager);
  const { workspace, files } = rt.business!;
  const put = async (name: string, text: string) => {
    const bytes = Buffer.from(text);
    const prepared = await files.prepare(name, bytes);
    const ref = workspace.put(actor, { name, bytes, mimeType: prepared.mimeType, kind: "upload" });
    files.commitIndex(actor, ref.id, prepared);
  };
  if (data) await put("Customer Payments.csv", data);
  const turn = (text: string) => rt.harness.handleMessage({ actor, sessionId: "sources", text });
  const drafts = () => rt.db.prepare("SELECT id FROM mock_email_drafts").all();
  const ctx = (userMessage: string) => toolCtx(rt, actor.userId, { userMessage });
  return { put, llm, turn, drafts, ctx };
}

describe("Use the requested business source before answering or drafting", () => {
  it("uses a verified new sheet for an unsent total-only draft without creating extra invoices", async () => {
    const { turn, llm, drafts } = await setup([
      callTools(["sheet_create", { name: "Unpaid invoices", format: "csv", columns: ["Name", "Amount"], rows: [["Lee", 200], ["Kim", 150]] }]),
      callTools(["email_draft", draft("The unpaid total is 350.00.")]),
    ]);
    const result = await turn("make a sheet of unpaid invoices: Lee 200, Kim 150, then draft an email to " + address + " with the total");
    expect(result.toolResults.map((r) => [r.tool, r.ok])).toEqual([["sheet_create", true], ["email_draft", true]]);
    expect(llm.requests[0].tools?.map((t) => t.name)).not.toContain("create_document");
    expect(drafts()).toHaveLength(1);
  });

  it("rejects changed rows even when they sum to the same total", async () => {
    const { ctx } = await setup();
    const text = "make a sheet of unpaid invoices: Lee 200, Kim 150, then draft an email to " + address + " with the total";
    const input = { name: "Unpaid invoices", format: "csv", columns: ["Name", "Amount"], rows: [["Lee", 150], ["Kim", 200]] };
    expect(await rt.registry.execute("sheet_create", input, await ctx(text))).toMatchObject({ ok: false });
  });

  it("preserves a single document source and rejects conflicting or malformed references", async () => {
    const { ctx } = await setup();
    const content = { title: "Outstanding balances", format: "md", sections: [{ content: "Avery 125, Devon 275." }] };
    const document = async (extra: object) => rt.registry.execute("create_document", { ...content, ...extra },
      await ctx("Write a report about unpaid invoices."));
    expect(await document({ source: "Payments.csv", sources: ["Other.csv"] })).toMatchObject({ ok: false });
    expect(await document({ source: { file: "Payments.csv" } })).toMatchObject({ ok: false });
    expect(await document({ source: "Payments.csv", extra: true })).toMatchObject({ ok: false });
    const result = await document({ source: "Payments.csv" });
    expect(result).toMatchObject({ ok: true, verification: { status: "verified" } });
    if (!result.ok) return;
    const actor = await rt.resolveActor(USERS.crunchManager);
    const { bytes } = rt.business!.workspace.read(actor, (result.output as { id: string }).id);
    expect(bytes.toString()).toContain("Payments.csv");
  });

  it("finishes on a single verified draft even if the same call is proposed twice with different wording", async () => {
    const { turn, drafts, llm } = await setup([callTools(
      ["email_draft", draft("See you on Tuesday.")],
      ["email_draft", draft("See you on Tuesday!")],
    )]);
    const result = await turn("Draft an email to " + address + " confirming Tuesday.");
    expect(result.reply).toContain("See you on Tuesday.");
    expect(result.status).toBe("succeeded");
    expect(drafts()).toHaveLength(1);
    expect(llm.callCount).toBe(1);
  });

  it("still completes a request for two separate drafts", async () => {
    const { turn, drafts } = await setup([callTools(["email_draft", draft("Option one")]),
      callTools(["email_draft", draft("Option two")])]);
    await turn("Draft two separate emails to " + address + " with different wording.");
    expect(drafts()).toHaveLength(2);
  });

  it("keeps a paraphrased reply on its original thread, or asks when there are two possible originals", async () => {
    const { ctx, drafts } = await setup();
    const original = { id: "repair-1", from: "avery@example.test", to: ["shop@example.test"], threadId: "repair",
      subject: "Will it be ready on Friday?", receivedAt: rt.clock().toISOString(), body: "Can I collect my bike?", attachments: [] };
    const mailbox = rt.business!.email as MockEmailProvider;
    mailbox.seed("crunch-tutor", [original]);
    const reply = { to: [original.from], subject: "Re: Repair timeline", body: "Ready on Friday!" };
    const ask = "Find the email from avery@example.test and draft a reply to the original message.";
    const first = await rt.registry.execute("email_draft", reply, await ctx(ask));
    expect(first).toMatchObject({ ok: true, output: { threadId: "repair", replyTo: original.id } });
    mailbox.seed("crunch-tutor", [{ ...original, id: "class-1", threadId: "class", subject: "What times are the classes?" }]);
    const second = await rt.registry.execute("email_draft", { ...reply, body: "The bike is ready" }, await ctx(ask));
    expect(second).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(drafts()).toHaveLength(1);
  });

  it.each(["search company files for the door code", "look up the supplier in our internal files", "search the uploaded lease",
    "compare unpaid invoices with recent reviews", "find our payroll records online", "find prices in the workbook", "find customer numbers in Staff.pdf"])(
    "keeps %s off web tools even after a public search", (text) => {
      const input = { text, recentTools: ["research"] };
      for (const offer of [offerResearch, offerWebFetch, offerWebSearchFollowUp]) expect(offer(input)).toBe(false);
      expect(routeExternal({ text, offeredTools: ["research", "web_fetch"] })).toBeUndefined();
    });

  it("researches only the public question when asked for a new comparison sheet", () => {
    const text = "Research three competitors online. Create a comparison spreadsheet with a source per row.";
    expect(offerResearch({ text, recentTools: [] })).toBe(true);
    expect(routeExternal({ text, offeredTools: ["research"] })).toEqual([{ name: "research", arguments: { question: "Research three competitors online" } }]);
  });

  it("searches a named internal file down to its last passage without mixing in another file", async () => {
    const { put, turn } = await setup();
    await put("Equipment manual.txt", "Equipment information. Normal daily care for the front counter.\n\n".repeat(600) +
      "The spare projector remote lives in the turquoise cabinet.");
    await put("Marketing.txt", "The spare projector remote is in the purple closet.");
    const result = await turn("Search the Equipment manual in company files for the spare projector remote.");
    const first = result.toolResults[0];
    expect(first).toMatchObject({ tool: "file_search", ok: true });
    expect(JSON.stringify(first.output)).toContain("turquoise cabinet");
    expect(JSON.stringify(first.output)).not.toContain("purple closet");
    expect(result.toolResults.some((r) => r.tool === "research")).toBe(false);
  });

  it("applies a source range before filtering, pagination, aggregation or sorting", async () => {
    const { ctx } = await setup([], payments);
    const result = await rt.registry.execute("sheet_query", {
      workbook: "Customer Payments.csv", metrics: [{ column: "Amount", op: "sum" }], limit: 25, sortBy: "Amount", descending: true,
    }, await ctx("Which of the first three records is unpaid?"));
    expect(result).toMatchObject({ ok: true, output: { matches: 1, aggregates: [{ value: 125 }] } });
    expect(JSON.stringify(result)).not.toContain("Devon");
    const page = await rt.registry.execute("sheet_query", { offset: 1 }, await ctx("Which of the first 3 rows is unpaid?"));
    expect(page).toMatchObject({ ok: true, output: { matches: 1, rows: [] } });
  });

  it("blocks placeholder amounts and stale evidence even if a valid amount also occurs", async () => {
    const { drafts, ctx } = await setup([], payments);
    for (const body of ["Total $0.00", "Please collect $150", "We billed $400. Total due $0.", "The balance is $4,000",
      "Total $400. Balance due 0.", "Total $400 ($125 and $275)", "Total £400", "Total -$400"]) {
      const result = await rt.registry.execute("email_draft", draft(body), { ...await ctx(request), verifiedOutstandingTotals: [400] });
      expect(result).toMatchObject({ ok: false });
    }
    const result = await rt.registry.execute("email_draft", draft("Total $400"), await ctx(request));
    expect(result).toMatchObject({ ok: false });
    expect(drafts()).toEqual([]);
  });

  it.each(["Who still owes us money?", "Look at who hasn't paid and put together a short report on outstanding balances.",
    "Show the unpaid customers in Customer Payments.csv."])("uses just unpaid names and amounts for %s", async (text) => {
    const { turn, llm } = await setup([], "Customer,Status,Amount,Phone\nAvery,unpaid,125,555-1111\nBlair,paid,175,555-2222\nDevon,no,275,555-3333");
    const { toolResults } = await turn(text);
    expect(toolResults[0]).toMatchObject({ tool: "sheet_query", ok: true, output: {
      columns: ["Customer", "Amount"], matches: 2, rows: [{ values: ["Avery", 125] }, { values: ["Devon", 275] }],
    } });
    const source = llm.requests[0].messages.find((m) => m.role === "tool")?.content;
    expect(source).toContain("Devon");
    expect(source).not.toMatch(/555-|Blair|Phone/);
  });

  it("never selects an entire payment book on its own for a specific client, period or ambiguous source", async () => {
    const { put } = await setup([], payments);
    const actor = await rt.resolveActor(USERS.crunchManager);
    const route = (text: string) => rt.business!.routeNamedSource({ text, actor, offeredTools: ["sheet_query"] });
    for (const scope of ["in March", "for Avery", "with multiple payments", "over $100"]) {
      expect(await route("List outstanding invoices " + scope)).toBeUndefined();
    }
    await put("More Payments.csv", payments);
    expect(await route("Who still owes us money?")).toBeUndefined();
    expect(await route("List outstanding invoices in More Payments.csv")).toHaveLength(1);
  });

  it("computes the balance before writing and verifies the saved amount", async () => {
    const { turn, drafts, llm } = await setup([callTools(["email_draft", draft("Total outstanding is $400.00.")])], payments);
    const result = await turn(request);
    expect(result.toolResults[0]).toMatchObject({ tool: "sheet_query", ok: true, output: { verifiedOutstanding: 400 } });
    expect(result.toolResults[1]).toMatchObject({ tool: "email_draft", ok: true });
    expect(drafts()).toHaveLength(1);
    const source = llm.requests[0].messages.find((m) => m.role === "tool");
    expect(source?.content).toContain("400");
    expect(source?.content).not.toMatch(/Avery|Devon|125|275/);
    expect(llm.requests[0].tools?.map((t) => t.name)).not.toContain("message_person");
  });

  it.each(["for Avery", "for November", "for the first three rows", "excluding refunds", "for those over $500", "by client"])(
    "won't use a company total to draft a narrower request (%s)", async (scope) => {
      const { ctx, drafts } = await setup([], payments);
      const message = request.replace("outstanding", "outstanding " + scope);
      const input = { workbook: "Customer Payments.csv", metrics: [{ column: "Amount", op: "sum" }] };
      expect(await rt.registry.execute("sheet_query", input, await ctx(message))).toMatchObject({ ok: false });
      expect(await rt.registry.execute("email_draft", draft("The total is $400"), await ctx(message))).toMatchObject({ ok: false });
      expect(drafts()).toEqual([]);
    });

  it("checks the named sheet, rejects an ambiguous source, and requires exactly the requested recipient", async () => {
    const { ctx, put, drafts } = await setup([], payments);
    await put("December Payments.csv", payments);
    const query = { workbook: "Customer Payments.csv", metrics: [{ column: "Amount", op: "sum" }] };
    expect(await rt.registry.execute("sheet_query", query, await ctx(request))).toMatchObject({ ok: false });
    const explicit = request.replace("outstanding", "outstanding in Customer Payments.csv");
    expect(await rt.registry.execute("sheet_query", query, await ctx(explicit))).toMatchObject({ ok: true, output: { verifiedOutstanding: 400 } });
    expect(await rt.registry.execute("sheet_query", { ...query, workbook: "December Payments.csv" }, await ctx(explicit))).toMatchObject({ ok: false });
    const context = { ...await ctx(explicit), verifiedOutstandingTotals: [400] };
    for (const change of [{ to: ["spam@example.test"] }, { replyTo: "other" }, { attachments: ["08d2dcfe-8042-460c-8a7d-d58a3c77af5c"] }]) {
      expect(await rt.registry.execute("email_draft", { ...draft("Total $400"), ...change }, context)).toMatchObject({ ok: false });
    }
    expect(drafts()).toEqual([]);
  });

  it.each(["partially paid,70", "pending,24", ",50", "unpaid,", "unpaid,25.005"])("does not guess when a payment needs review (%s)", async (row) => {
    const { turn, drafts } = await setup([callTools(["email_draft", draft("Total outstanding is $400.")])], payments + "\nErin," + row);
    const result = await turn(request);
    expect(result.toolResults[0]).toMatchObject({ tool: "sheet_query", ok: false });
    expect(drafts()).toEqual([]);
  });
});

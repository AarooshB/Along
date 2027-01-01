import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntime, type Runtime } from "../src/bootstrap";
import { encodeSpreadsheet } from "../src/business/spreadsheetWrite";
import { config } from "../src/config";
import type { ToolContext } from "../src/harness/types";
import { MockLLMClient, callTools, say } from "../src/llm/mockLlmClient";

const now = new Date("2027-01-01T19:00:00Z");
let rt: Runtime | undefined;
afterEach(() => rt?.db.close());

async function setup(llm = new MockLLMClient([])) {
  const runtime = rt = createRuntime({
    ...config, dbPath: ":memory:", traceLog: false,
    memory: { ...config.memory, enabled: false },
    adapters: { ...config.adapters, action: "mock", memory: "mock" },
    business: { ...config.business, enabled: true, browser: "off", email: "off" },
    external: { ...config.external, disabledTools: [], search: { ...config.external.search, enabled: false, provider: "none" },
      fetch: { ...config.external.fetch, enabled: false } },
  }, { companySeeds: [], interpreter: null, llm, clock: () => now });
  const { manager: actor } = await runtime.createOnboardingCompany({ businessName: "Beacon Equipment Hire", timezone: "America/Los_Angeles" });
  const business = runtime.business!;
  const files = runtime.harness.fileRequests!;
  const ctx: ToolContext = { actor, sessionId: "work", source: "direct", now };
  const put = async (name: string, body: string | Buffer, focus = false) => {
    const bytes = Buffer.from(body);
    const prepared = await business.files.prepare(name, bytes);
    const ref = business.workspace.put(actor, { name, bytes, mimeType: prepared.mimeType, kind: "upload" });
    business.files.commitIndex(actor, ref.id, prepared);
    if (focus) files.focus(actor, ctx.sessionId, ref.id, ctx.now);
    return ref;
  };
  const ask = (text: string, sessionId = ctx.sessionId) => runtime.chat({ userId: actor.userId, sessionId, message: text });
  return { runtime, actor, business, files, ctx, put, ask, llm };
}

async function twoTabs() {
  const first = await JSZip.loadAsync(await encodeSpreadsheet("xlsx", [["Units"], [5], [11]]));
  const second = await JSZip.loadAsync(await encodeSpreadsheet("xlsx", [["Units"], [125], [275]]));
  const workbook = await first.file("xl/workbook.xml")!.async("string");
  const relationships = await first.file("xl/_rels/workbook.xml.rels")!.async("string");
  first.file("xl/workbook.xml", workbook.replace('name="Sheet1"', 'name="Dispatch"')
    .replace("</sheets>", '<sheet name="Returns" sheetId="2" r:id="rId2"/></sheets>'));
  first.file("xl/_rels/workbook.xml.rels", relationships.replace("</Relationships>",
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'));
  first.file("xl/worksheets/sheet2.xml", await second.file("xl/worksheets/sheet1.xml")!.async("string"));
  return first.generateAsync({ type: "nodebuffer" });
}

describe("business answers from uploaded records", () => {
  it("calculates an explicitly named whole-file total in code and preserves tool history for a follow-up", async () => {
    const llm = new MockLLMClient([
      (request) => {
        expect(request.messages).toContainEqual(expect.objectContaining({ role: "tool", toolName: "sheet_query" }));
        expect(request.messages).toContainEqual(expect.objectContaining({ role: "assistant", content: expect.stringContaining("Source: Hire Book.csv") }));
        return callTools(["sheet_query", { workbook: "Hire Book.csv", filters: [{ column: "Branch", op: "eq", value: "Canal" }],
          metrics: [{ column: "Revenue", op: "sum" }] }]);
      }, say("Canal total 830."),
    ]);
    const { put, ask } = await setup(llm);
    await put("Hire Book.csv", "Branch,Revenue\nCanal,830\nHarbor,62");
    await put("Other Book.csv", "Branch,Revenue\nCanal,99999");
    const total = await ask("What is the total revenue in Hire Book.csv?");
    expect(total.reply).toContain("Total of Revenue 892");
    expect(total.reply).toContain("Source: Hire Book.csv · Hire Book · revision 1 · rows 2–3");
    expect(total.toolResults).toMatchObject([{ tool: "sheet_query", ok: true, output: { aggregates: [{ value: 892 }] } }]);
    expect(llm.callCount).toBe(0);
    const filtered = await ask("And how much for Canal?");
    expect(filtered.toolResults[0]).toMatchObject({ tool: "sheet_query", ok: true, output: { aggregates: [{ value: 830 }] } });
    expect(filtered.reply).toContain("830");
  });

  it("uses every uploaded row for a caption and focused follow-ups including a literal filter and a blank count", async () => {
    const { files, put, ctx, ask, llm } = await setup();
    const rows = Array.from({ length: 90 }, () => "Canal,tap,10," + "routine rental ".repeat(17));
    const ref = await put("Branch takings.csv", ["Branch,Tender,Revenue,Notes", ...rows, "Forge,voucher,42220,last row", "Forge,,30,end"].join("\n"));
    const caption = await files.handle("Add up the revenue for this spreadsheet", ctx, ref);
    expect(caption).toContain("43,150");
    expect(caption).toContain("rows 2–93");
    const vouchers = await ask("What is the total for just voucher transactions?");
    expect(vouchers.reply).toContain("Total of Revenue 42,220");
    expect(vouchers.reply).toContain("Tender = voucher");
    const blanks = await ask("How many orders are missing a tender?");
    expect(blanks.reply).toMatch(/^1 matching row · Tender = blank/);
    const ranked = await ask("Which branch generated the most revenue?");
    expect(ranked.reply).toMatch(/^Forge · Total of Revenue 42,250/);
    expect(llm.callCount).toBe(0);
    expect(await files.handle("Which shifts have the most open hours?", ctx)).toBeUndefined();
    expect(await files.handle("How many orders are missing a tender?", { ...ctx, sessionId: "other" })).toBeUndefined();
    expect(await files.handle("How many orders are missing a tender?", { ...ctx, now: new Date(+now + 16 * 60_000) })).toBeUndefined();
  });

  it("offers one read-only planner call with no row previews and pins the executed source", async () => {
    const llm = new MockLLMClient([(request) => {
      expect(request.tools?.map(({ name }) => name)).toEqual(["sheet_query"]);
      expect(request.messages.at(-1)?.content).not.toContain("Private fixture contact");
      expect(request.messages.at(-1)?.content).toContain('"untrustedHeaders":["Depot","Method","Quantity","Contact"]');
      return callTools(["sheet_query", { workbook: "Unrelated.csv", tab: "Wrong tab", groupBy: "Depot", groupOrder: "highest", groupLimit: 1,
        filters: [{ column: "Method", op: "eq", value: "collect" }], metrics: [{ column: "Quantity", op: "sum" }] }]);
    }]);
    const { put, files, ctx } = await setup(llm);
    await put("Unrelated.csv", "Depot,Method,Quantity,Contact\nA,collect,90000,Other");
    const ref = await put("Stock dispatch.csv", "Depot,Method,Quantity,Contact\nA,collect,5,Private fixture contact\nB,collect,31,Other\nA,deliver,87,Other");
    const answer = await files.handle("For collection orders, show the depot with the highest quantity", ctx, ref);
    expect(answer).toMatch(/^B · Total of Quantity 31/);
    expect(answer).toContain("2 matching rows · Method = collect");
    expect(answer).toContain("Source: Stock dispatch.csv");
    expect(answer).not.toContain("90000");
    expect(llm.callCount).toBe(1);
  });

  it("asks for a tab and preserves explicit tab selection for subsequent questions", async () => {
    const { put, ask, runtime, ctx, llm } = await setup();
    const ref = await put("Stock Workbook.xlsx", await twoTabs(), true);
    const generic = await runtime.registry.execute("sheet_query", { workbook: ref.id, metrics: [{ op: "sum", column: "Units" }] }, ctx);
    expect(generic).toMatchObject({ ok: false, errorType: "validation_error", message: expect.stringMatching(/Dispatch.*Returns/) });
    const choice = await ask("What is the total units in this workbook?");
    expect(choice.reply).toMatch(/Which tab.*Dispatch.*Returns/);
    expect((await ask("What is the total units in the Returns tab of this workbook?")).reply).toMatch(/Total of Units 400.*\n.*\nSource: .*Returns/s);
    expect((await ask("How many units in the Dispatch tab?")).reply).toMatch(/Total of Units 16.*\n.*\nSource: .*Dispatch/s);
    expect(llm.callCount).toBe(0);
  });

  it("distinguishes blanks, missing formula results, and spreadsheet errors in calculation columns", async () => {
    const { put, ask, ctx, runtime } = await setup();
    const bytes = await encodeSpreadsheet("xlsx", [["Depot", "Revenue"], ["Canal", 75], ["Canal", null], ["Forge", 200], ["Ridge", 900]]);
    const zip = await JSZip.loadAsync(bytes);
    const body = await zip.file("xl/worksheets/sheet1.xml")!.async("string");
    zip.file("xl/worksheets/sheet1.xml", body.replace("<v>200</v>", "<f>8*25</f>")
      .replace('<c r="B5"><v>900</v></c>', '<c r="B5" t="e"><v>#N/A</v></c>'));
    const ref = await put("Till counts.xlsx", await zip.generateAsync({ type: "nodebuffer" }), true);
    const metric = { workbook: ref.id, metrics: [{ op: "sum", column: "Revenue" }] };
    expect((await ask("What is the total revenue in this spreadsheet?")).reply).toMatch(/Sheet1!B4.*recalculate/);
    const forge = await runtime.registry.execute("sheet_query", { ...metric, filters: [{ column: "Depot", op: "eq", value: "Ridge" }] }, ctx);
    expect(forge).toMatchObject({ ok: false, message: expect.stringContaining("Sheet1!B5") });
    const canal = await ask("What is the total revenue for Canal?");
    expect(canal.reply).toMatch(/Total of Revenue 75 \(1 blank cell excluded\)/);
    const raw = await runtime.registry.execute("sheet_query", { workbook: ref.id, select: ["Revenue"] }, ctx);
    expect(raw).toMatchObject({ ok: true, output: { rows: expect.arrayContaining([
      { row: 3, values: [null] }, { row: 4, values: [null], unavailable: ["Revenue"] },
    ]) } });
  });

  it("continues the verified measure and literal filter until another topic takes over", async () => {
    const { put, ask, files, ctx, llm } = await setup();
    await put("Counter exports.csv", "Branch,Revenue,Day\nQuay,10,Friday\nQuay,24,Friday\nMill,103,Thursday", true);
    expect((await ask("Total revenue in this spreadsheet?")).reply).toContain("Total of Revenue 137");
    expect((await ask("And for Quay?")).reply).toMatch(/Total of Revenue 34.*\n.*Branch = quay/i);
    expect((await ask("How about the average?")).reply).toMatch(/Average of Revenue 17.*\n.*Branch = quay/i);
    expect((await ask("And Mill?")).reply).toMatch(/Average of Revenue 103.*\n.*Branch = mill/i);
    expect((await ask("How many transactions were there?")).reply).toMatch(/^3 matching rows/);
    expect((await ask("Average revenue per transaction?")).reply).toMatch(/^Average of Revenue 45\.666/);
    expect((await ask("Total revenue in the Backup tab of this spreadsheet?")).reply).toMatch(/^Which tab.*Counter exports/);
    expect(await files.handle("What's my schedule?", ctx)).toBeUndefined();
    expect(await files.handle("And Friday?", ctx)).toBeUndefined();
    expect(await files.handle("What about Quay?", ctx)).toBeUndefined();
    expect((await ask("What's the total revenue in this spreadsheet?")).reply).toContain("Total of Revenue 137");
    expect(llm.callCount).toBe(0);
  });

  it("asks for scope before applying a continuation to a query with multiple filters", async () => {
    const llm = new MockLLMClient([callTools(["sheet_query", { metrics: [{ column: "Revenue", op: "sum" }], filters: [
      { column: "Branch", op: "eq", value: "Quay" }, { column: "Tender", op: "eq", value: "Card" },
    ] }])]);
    const { put, ask } = await setup(llm);
    await put("Counter exports.csv", "Branch,Revenue,Tender\nQuay,10,Card\nQuay,24,Cash\nMill,103,Card\nMill,300,Cash", true);
    expect((await ask("Show the card revenue at Quay in this spreadsheet.")).reply).toContain("Total of Revenue 10");
    expect((await ask("And Mill?")).reply).toMatch(/Which measure and filters/);
    expect(llm.callCount).toBe(1);
  });

  it("counts missing column values in the workbook last verified in a manager DM without a record ID", async () => {
    const { put, files, ctx, actor, runtime, llm } = await setup();
    await put("Market register.csv", ["Branch,Delivery method,Revenue",
      ...Array.from({ length: 40 }, () => "Quay,Collection,10"), "Mill,,50"].join("\n"));
    await put("Other register.csv", "Branch,Delivery method,Revenue\nQuay,,1\nQuay,,2");
    const sender = "+13105550123";
    const conversationId = "fixture-blank-count";
    runtime.local!.directory.addContact({ phone: sender, companyId: actor.companyId, userId: actor.userId });
    const send = (text: string, messageId: string) => runtime.imessage.handle({ text, chatType: "dm", sender, conversationId, messageId });
    const total = await send("What's the total in Market register.csv?", "total");
    expect(total.turn?.toolResults).toMatchObject([{ ok: true, tool: "sheet_query" }]);
    const reply = await send("How many transactions are missing a delivery method?", "blank");
    expect(reply.reply).toBe("1 matching row · Delivery method = blank\nSource: Market register.csv · Market register · revision 1 · rows 2–42");
    expect(llm.callCount).toBe(0);
    expect(await files.handle("How many transactions are missing a delivery method?", { ...ctx, sessionId: "other" })).toBeUndefined();
    const scoped = { ...ctx, sessionId: `imessage:${conversationId}` };
    await runtime.resetChat(actor.userId, scoped.sessionId);
    expect(await files.handle("How many transactions are missing a delivery method?", scoped)).toBeUndefined();
    expect((await send("What's the total in Market register.csv?", "after-reset")).turn?.toolResults[0]?.ok).toBe(true);
    const patch = runtime.db.prepare("UPDATE processed_messages SET result_json=? WHERE session_id=?");
    for (const legacy of ["{", JSON.stringify({ failed: false, reply: "Old reply without tool results" })]) {
      patch.run(legacy, scoped.sessionId);
      expect(await files.handle("How many transactions are missing a delivery method?", scoped)).toBeUndefined();
    }
  });

  it("distinguishes a blank count of zero, a missing header, and ambiguous headers", async () => {
    const { put, ask, llm } = await setup();
    await put("Market register.csv", "Branch,Delivery method,Collection method,Revenue\nQuay,Post,,50");
    expect((await ask("Count empty cells in Delivery method in Market register.csv.")).reply).toMatch(/^0 matching rows.*Delivery method = blank/);
    expect((await ask("Count blank cells in Contact number in Market register.csv.")).reply).toMatch(/Which column.*should I check for blanks/);
    expect((await ask("Count blank cells in method in Market register.csv.")).reply).toMatch(/Which column.*Delivery method, Collection method/);
    expect(llm.callCount).toBe(0);
  });
});

describe("answers from document evidence", () => {
  it("answers terse invoice follow-ups from the active upload without creating work or reminders", async () => {
    const { put, ask, files, ctx, runtime, llm } = await setup();
    await put("Vendor statement.txt", "Invoice No. 75\nTotal: $159.20\nDue date: 2027-02-14", true);
    expect((await ask("What's the due date?")).reply).toMatch(/^Due 2027-02-14\.\nSource: Vendor statement\.txt/);
    expect((await ask("And the amount?")).reply).toMatch(/^Invoice amount \$159\.20\.\nSource: Vendor statement\.txt/);
    expect(await files.handle("And the amount?", { ...ctx, sessionId: "other" })).toBeUndefined();
    expect(await files.handle("And the amount?", { ...ctx, actor: { ...ctx.actor, userId: "unrelated-manager" } })).toBeUndefined();
    expect(await files.handle("And the amount?", { ...ctx, now: new Date(+now + 16 * 60_000) })).toBeUndefined();
    expect(runtime.db.prepare("SELECT * FROM tickets").all()).toHaveLength(0);
    expect(runtime.db.prepare("SELECT * FROM outbox").all()).toHaveLength(0);
    expect(runtime.db.prepare("SELECT * FROM tool_approvals").all()).toHaveLength(0);
    expect(llm.callCount).toBe(0);
  });

  it("keeps the subject of a private document follow-up and cites newly matched evidence", async () => {
    const llm = new MockLLMClient([
      (req) => {
        const { untrustedExcerpts } = JSON.parse(req.messages.at(-1)!.content);
        const passage = untrustedExcerpts.find(({ location }: { location: string }) => location === "Slide 1");
        return say(JSON.stringify({ answer: "Dock K6.", sources: [passage.id] }));
      },
      (req) => {
        const { previousQuestion, untrustedExcerpts } = JSON.parse(req.messages.at(-1)!.content);
        expect(previousQuestion).toBe("Which dock does Cedar Wharf use in this file?");
        expect(untrustedExcerpts[0]).toMatchObject({ location: "Slide 2", excerpt: expect.stringContaining("S4") });
        return say(JSON.stringify({ answer: "Dock S4.", sources: [untrustedExcerpts[0].id] }));
      },
    ]);
    const { put, files, ctx, actor, runtime } = await setup(llm);
    const zip = new JSZip();
    zip.file("[Content_Types].xml", "<Types/>");
    zip.file("ppt/presentation.xml", '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>');
    zip.file("ppt/_rels/presentation.xml.rels", '<Relationships><Relationship Id="rId1" Type="relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="relationships/slide" Target="slides/slide2.xml"/></Relationships>');
    for (const [i, text] of ["Cedar Wharf uses dock K6.", "Lime Wharf uses dock S4. The math team staffs this location."].entries()) {
      zip.file(`ppt/slides/slide${i + 1}.xml`, `<p:sld><p:cSld><p:spTree><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:spTree></p:cSld></p:sld>`);
    }
    const ref = await put("Dispatch rules.pptx", await zip.generateAsync({ type: "nodebuffer" }));
    const sender = "+13105550123";
    const conversationId = "fixture-dm";
    runtime.local!.directory.addContact({ phone: sender, companyId: actor.companyId, userId: actor.userId });
    files.focus(actor, `imessage:${conversationId}`, ref.id, ctx.now);
    const send = (text: string, messageId: string) => runtime.imessage.handle({ text, chatType: "dm", sender, conversationId, messageId });
    expect(await send("Which dock does Cedar Wharf use in this file?", "one")).toMatchObject({ reply: "Dock K6.\nSource: Dispatch rules.pptx · Slide 1" });
    expect(await send("And Lime Wharf?", "two")).toMatchObject({ reply: "Dock S4.\nSource: Dispatch rules.pptx · Slide 2" });
    const dm = { ...ctx, sessionId: `imessage:${conversationId}` };
    expect(await files.handle("What shifts are open?", dm)).toBeUndefined();
    expect(await files.handle("What about math?", dm)).toBeUndefined();
    expect(llm.callCount).toBe(2);
  });

  it("searches the whole index for a targeted question and handles an unrelated topic without a model call", async () => {
    const llm = new MockLLMClient([(request) => {
      const { untrustedExcerpts } = JSON.parse(request.messages.at(-1)!.content);
      const hit = untrustedExcerpts.find(({ excerpt }: { excerpt: string }) => excerpt.includes("63 calendar days"));
      expect(hit.location).toBe("Lines 30–31");
      return say(JSON.stringify({ answer: "The replacement window is 63 calendar days.", sources: [hit.id] }));
    }]);
    const { put, ask } = await setup(llm);
    const filler = Array.from({ length: 30 }, (_, i) => `Regular depot servicing ${i} ` + "oil and tool checklist ".repeat(25));
    await put("Field Handbook.txt", [...filler, "Replacement window for faulty reference gauges is 63 calendar days."].join("\n"), true);
    const result = await ask("What does this file say about the replacement window for faulty gauges?");
    expect(result.reply).toBe("The replacement window is 63 calendar days.\nSource: Field Handbook.txt · Lines 30–31");
    expect((await ask("What does the file say about helicopter costs?")).reply).toMatch(/couldn't find relevant text/);
    expect(llm.callCount).toBe(1);
  });

  it("reads a matching Word table row together with its header and rejects unsupported cited values", async () => {
    const llm = new MockLLMClient([(request) => {
      const { untrustedExcerpts } = JSON.parse(request.messages.at(-1)!.content);
      const row = untrustedExcerpts.find(({ location }: { location: string }) => location === "Table 1 row 26");
      const header = untrustedExcerpts.find(({ location }: { location: string }) => location === "Table 1 row 1");
      expect(row.excerpt).toContain("8153");
      expect(header.excerpt).toContain("Desk extension");
      return say(JSON.stringify({ answer: "The Facilities desk extension is 9999.", sources: [header.id, row.id] }));
    }]);
    const { put, ask } = await setup(llm);
    const zip = new JSZip();
    zip.file("[Content_Types].xml", "<Types/>");
    const row = (a: string, b: string) => `<w:tr><w:tc><w:p><w:r><w:t>${a}</w:t></w:r></w:p></w:tc>` +
      `<w:tc><w:p><w:r><w:t>${b}</w:t></w:r></w:p></w:tc></w:tr>`;
    zip.file("word/document.xml", "<w:document><w:body><w:tbl>" + row("Department", "Desk extension") +
      Array.from({ length: 24 }, (_, i) => row(`Team ${i}`, String(1000 + i))).join("") + row("Facilities", "8153") + "</w:tbl></w:body></w:document>");
    await put("Contact Directory.docx", await zip.generateAsync({ type: "nodebuffer" }), true);
    const result = await ask("What's the Facilities desk extension in this document?");
    expect(result.reply).not.toContain("9999");
    expect(result.reply).toContain("8153");
    expect(result.reply).toContain("Table 1 row 26");
  });
});

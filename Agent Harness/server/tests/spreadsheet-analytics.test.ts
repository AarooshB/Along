import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { encodeSpreadsheet, SPREADSHEET_MIME } from "../src/business/spreadsheetWrite";
import { config } from "../src/config";
import { callTools, MockLLMClient, say } from "../src/llm/mockLlmClient";
import { testRuntime, toolCtx, USERS, type TestRuntime } from "./helpers";

let rt: TestRuntime;
afterEach(() => rt?.db.close());

async function sheet(data: string | Buffer) {
  rt = testRuntime(new MockLLMClient([]), {
    config: { business: { ...config.business, enabled: true, email: "mock", browser: "off" } },
  });
  const actor = await rt.resolveActor(USERS.crunchManager);
  const format = typeof data === "string" ? "csv" : "xlsx";
  rt.business!.workspace.put(actor, {
    name: "Transactions." + format, kind: "upload", mimeType: SPREADSHEET_MIME[format], bytes: Buffer.from(data),
  });
  return async (args: object, userMessage?: string) =>
    rt.registry.execute("sheet_query", args, await toolCtx(rt, actor.userId, { userMessage }));
}

const largest = "What's the most anyone has paid us in one go?";
const november = "How much did we take in across November?";
const sales = "Date,Amount\n2026-10-30,890\n2026-11-01,350\n2026-11-10,515\n2026-11-16,575\n2026-12-02,900";
const metrics = ["min", "max"].map((op) => ({ column: "Amount", op }));

const current = "Calculate our revenue this month from the Date and Amount columns in Cafe Sales.csv.";
const sum = { workbook: "Cafe Sales.csv", metrics: [{ op: "sum", column: "Amount" }] };

async function salesTurn(text: string, now: string, source = sales, args: object = sum) {
  const llm = new MockLLMClient([
    callTools(["sheet_query", args]),
    (request) => say("Tool result: " + request.messages.at(-1)?.content),
  ]);
  rt = testRuntime(llm, {
    clock: () => new Date(now),
    redactTraces: false, // assert the local date on these synthetic fixtures
    config: { business: { ...config.business, enabled: true, email: "mock", browser: "off" } },
  });
  const actor = await rt.resolveActor(USERS.cafeManager);
  for (const [name, data] of [["Cafe Sales.csv", source], ["Other sales.csv", "Date,Amount\n2026-11-02,9999"]]) {
    const bytes = Buffer.from(data);
    const { workspace, files } = rt.business!;
    const prepared = await files.prepare(name, bytes);
    const ref = workspace.put(actor, { name, kind: "upload", mimeType: prepared.mimeType, bytes });
    files.commitIndex(actor, ref.id, prepared);
  }
  return rt.harness.handleMessage({ actor, sessionId: "monthly", text });
}

describe("Relative monthly revenue from a named sheet", () => {
  it.each([
    ["2026-11-18T18:00:00Z", "2026-11-18", 3, 1440],
    ["2026-12-01T07:59:59Z", "2026-11-30", 3, 1440],
    ["2026-12-01T08:00:00Z", "2026-12-01", 1, 900],
  ] as const)("uses the company's local date at %s, even when the model forgets the filter", async (now, today, matches, value) => {
    const turn = await salesTurn(current, now);
    expect(turn.trace.find((e) => e.type === "context")).toMatchObject({ info: { today, timezone: "America/Los_Angeles" } });
    expect(turn.toolResults).toMatchObject([{ ok: true, input: sum, output: {
      workbook: { name: "Cafe Sales.csv" }, matches, rows: [], aggregates: [{ column: "Amount", op: "sum", value }],
    } }]);
    expect(turn.reply).toContain('"value":' + value);
    expect(turn.reply).not.toContain("9999");
  });

  it("uses explicitly named fields and the previous calendar year for last month", async () => {
    const text = "Calculate total sales last month from the Payment Date and Total columns in Cafe Sales.csv.";
    const data = "Date,Payment Date,Amount,Total\n2026-11-03,2026-12-18,150,75\n2026-12-18,2025-12-04,99,125";
    const turn = await salesTurn(text, "2027-01-03T16:00:00Z", data, { metrics: [{ op: "sum", column: "Total" }] });
    expect(turn.toolResults[0]).toMatchObject({ ok: true, output: { matches: 1, aggregates: [{ column: "Total", value: 75 }] } });
  });

  it("resolves a named month and named workbook in the same question", async () => {
    const turn = await salesTurn("How much did we take in across November from Cafe Sales.csv?", "2026-12-03T16:00:00Z");
    expect(turn.toolResults[0]).toMatchObject({ ok: true, output: { matches: 3, aggregates: [{ value: 1440 }] } });
  });

  it("refuses a model-selected workbook that disagrees with the one the sender named", async () => {
    const turn = await salesTurn(current, "2026-11-18T18:00:00Z", sales, { ...sum, workbook: "Other sales.csv" });
    expect(turn.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(turn.reply).not.toContain("9999");
  });

  it("does not substitute different headers for named fields", async () => {
    const turn = await salesTurn(current, "2026-11-18T18:00:00Z", "Payment Date,Total\n2026-11-10,990");
    expect(turn.toolResults[0]).toMatchObject({ ok: false, errorType: "validation_error" });
  });

  it("asks for a month when the calling context lacks a trusted local date", async () => {
    const query = await sheet(sales);
    expect(await query({ metrics: sum.metrics }, "What is our total revenue this month?"))
      .toMatchObject({ ok: false, errorType: "validation_error" });
  });
});

describe("sheet_query numeric extrema", () => {
  it("groups after filtering and computes both extrema over all matches before pagination", async () => {
    const query = await sheet("Store,Amount\nEast,6.05\nWest,-2\nWest,\nWest,18\nEast,1000\nEast,-3.5");
    const result = await query({
      metrics, groupBy: "Store", filters: [{ column: "Amount", op: "neq", value: 1000 }], limit: 1, offset: 1,
    });
    expect(result).toMatchObject({ ok: true, output: {
      matches: 5, rows: [{ row: 3 }],
      aggregates: [{ op: "min", value: -3.5, samples: 4 }, { op: "max", value: 18, samples: 4 }],
      groups: [
        { label: "East", metrics: [{ value: -3.5 }, { value: 6.05 }] },
        { label: "West", metrics: [{ value: -2 }, { value: 18 }] },
      ],
    } });
  });

  it("reports null for no numeric samples and rejects nonnumeric text", async () => {
    const query = await sheet("Name,Amount\nA,\nB,unknown");
    expect(await query({ metrics, filters: [{ column: "Name", op: "eq", value: "A" }] })).toMatchObject({
      ok: true, output: { aggregates: [{ value: null, samples: 0 }, { value: null, samples: 0 }] },
    });
    expect(await query({ metrics })).toMatchObject({ ok: false, errorType: "validation_error" });
  });

  it("does not use the only numeric column as an unrelated extremum", async () => {
    const query = await sheet("Product,Quantity\nChalk,54");
    expect(await query({ metrics })).toMatchObject({ ok: false, errorType: "validation_error" });
  });
});

describe("Single-payment and named-month questions", () => {
  it("computes the largest paid transaction even with a model limit, no status filter and larger unpaid rows", async () => {
    const query = await sheet("Name,Status,Amount\nA,paid,15\nB,unpaid,1300\nC,paid,660\nD,pending,1800\nE,paid,600");
    const result = await query({ metrics: [{ column: "Amount", op: "max" }], limit: 1 }, largest);
    expect(result).toMatchObject({ ok: true, output: {
      matches: 3, rows: [], aggregates: [{ column: "Amount", op: "max", value: 660, samples: 3 }],
    } });
    expect(result.ok && JSON.parse(result.modelContent)).toMatchObject({ aggregates: [{ value: 660 }], truncated: false });
  });

  it("recognizes equivalent paid flags and a request for the smallest payment", async () => {
    const query = await sheet("Paid,Amount\nno,0\nyes,45\ntrue,50\n0,1\n1,12.50\nsettled,95");
    expect(await query({ sortBy: "Amount", limit: 1 }, "What's the smallest single payment?")).toMatchObject({
      ok: true, output: { matches: 4, aggregates: [{ op: "min", value: 12.5 }] },
    });
    expect(await query({ metrics, filters: [{ column: "Paid", op: "eq", value: "no" }] }, "Show unpaid rows")).toMatchObject({
      ok: true, output: { matches: 1, aggregates: [{ value: 0 }, { value: 0 }] },
    });
  });

  it.each(["Status,Amount\nunpaid,125\npending,400", "Status,Amount\npaid,125\n,400",
    "Status,Amount\npaid,125\npartially paid,900", "Name,Amount\nK,225"])(
    "does not report an unverified payment (%s)", async (data) => {
      const query = await sheet(data);
      expect(await query({ metrics: [{ column: "Amount", op: "max" }] }, largest))
        .toMatchObject({ ok: false, errorType: "validation_error" });
    });

  it("keeps a model's paid search from also matching unpaid", async () => {
    const query = await sheet("Name,Payment Status,Amount\nA,paid,11\nB,unpaid,20");
    expect(await query({ search: "paid" }, largest)).toMatchObject({
      ok: true, output: { matches: 1, aggregates: [{ op: "max", value: 11 }] },
    });
    expect(await query({ filters: [{ column: "Payment Status", op: "eq", value: "unpaid" }] }, largest))
      .toMatchObject({ ok: false, errorType: "validation_error" });
  });

  it.each([
    {},
    { tab: "Sales", metrics: [{ column: "total", op: "sum" }], limit: 2 },
    { filters: [{ column: "Date", op: "eq", value: "November" }] },
  ])("derives a full November total and keeps the sample out of the model's arithmetic (%j)", async (args) => {
    const query = await sheet(sales);
    const result = await query(args, november);
    expect(result).toMatchObject({ ok: true, output: {
      matches: 3, rows: [], aggregates: [{ column: "Amount", op: "sum", value: 1440, samples: 3 }],
    } });
    expect(result.ok && JSON.parse(result.modelContent)).toMatchObject({ aggregates: [{ value: 1440 }], rows: [], truncated: false });
  });

  it("requires a year when more than one November is present and excludes unpaid transactions", async () => {
    const query = await sheet("Date,Status,Amount\n2025-11-01,paid,500\n2026-11-01,paid,125\n2026-11-30,unpaid,700");
    expect(await query({}, november)).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(await query({}, "What was our total revenue in November 2026?")).toMatchObject({
      ok: true, output: { matches: 1, aggregates: [{ value: 125 }] },
    });
  });

  it("resolves other months and checks any supplied boundaries against the whole period", async () => {
    const query = await sheet("Date,Amount\n2024-02-01,4.05\n2024-02-29,5.1\n2024-03-01,10");
    const filters = [{ column: "Date", op: "gte", value: "2024-02-01" }, { column: "Date", op: "lt", value: "2024-03-01" }];
    const user = "How much did we bring in during Feb 2024?";
    expect(await query({ filters }, user)).toMatchObject({
      ok: true, output: { matches: 2, aggregates: [{ op: "sum", value: 9.15 }] },
    });
    expect(await query({ filters: [{ column: "Date", op: "lt", value: "2024-02-29" }] }, user))
      .toMatchObject({ ok: false, errorType: "validation_error" });
    expect(await query({}, "What were the totals for March and April?")).toMatchObject({ ok: true, output: { aggregates: [] } });
  });

  it("does not pick one of two workbooks for an unqualified question", async () => {
    const query = await sheet(sales);
    const actor = await rt.resolveActor(USERS.crunchManager);
    rt.business!.workspace.put(actor, {
      name: "Other sales.csv", kind: "upload", mimeType: SPREADSHEET_MIME.csv, bytes: Buffer.from("Date,Amount\n2026-11-01,5"),
    });
    expect(await query({ workbook: "Transactions.csv" }, november)).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(await query({ workbook: "Other sales.csv", metrics })).toMatchObject({
      ok: true, output: { aggregates: [{ value: 5 }, { value: 5 }] },
    });
  });

  it.each([
    "Date,Amount\n2026-11-02,20\n,400",
    "Date,Amount\n2026-11-02,20\n2026-11,400",
    "Date,Amount\n2026-11-02,20\n2026-11-31,400",
    "Date,Amount\n2026-11-02,20\n2026-11-03,",
    "Order Date,Payment Date,Amount\n2026-10-28,2026-11-01,450",
    "Date,Quantity\n2026-11-02,20",
    "Date,Amount,Revenue\n2026-11-02,20,30",
  ])("declines incomplete or ambiguous monthly records (%s)", async (data) => {
    const query = await sheet(data);
    expect(await query({}, november)).toMatchObject({ ok: false, errorType: "validation_error" });
  });

  it("never broadens an extra filter or replaces an unrelated query", async () => {
    const query = await sheet("Date,Store,Amount\n2026-11-02,West,20\n2026-11-03,East,40");
    const filters = [{ column: "Store", op: "eq", value: "West" }];
    expect(await query({ filters }, november)).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(await query({ filters, metrics }, "Show me November minimum and maximum amounts at West")).toMatchObject({
      ok: true, output: { matches: 1, rows: [{ row: 2 }], aggregates: [{ value: 20 }, { value: 20 }] },
    });
    expect(await query({}, "List November transactions")).toMatchObject({ ok: true, output: { matches: 2, aggregates: [] } });
  });

  it("asks for a tab on a whole-month question and preserves explicit tab selection for ordinary reads", async () => {
    const zip = await JSZip.loadAsync(await encodeSpreadsheet("xlsx", [["Date", "Amount"], ["2026-11-02", 55]]));
    const workbook = await zip.file("xl/workbook.xml")!.async("string");
    const relationships = await zip.file("xl/_rels/workbook.xml.rels")!.async("string");
    zip.file("xl/workbook.xml", workbook.replace("</sheets>", '<sheet name="Second" sheetId="2" r:id="rId2"/></sheets>'));
    zip.file("xl/_rels/workbook.xml.rels", relationships.replace("</Relationships>",
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'));
    zip.file("xl/worksheets/sheet2.xml", await zip.file("xl/worksheets/sheet1.xml")!.async("string"));
    const query = await sheet(await zip.generateAsync({ type: "nodebuffer" }));
    expect(await query({}, november)).toMatchObject({ ok: false, errorType: "validation_error" });
    expect(await query({ tab: "Second", metrics })).toMatchObject({ ok: true, output: { tab: "Second", aggregates: [{ value: 55 }, { value: 55 }] } });
  });
});

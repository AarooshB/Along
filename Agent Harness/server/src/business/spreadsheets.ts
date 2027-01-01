import { singular } from "../harness/probeTerms";
import { checkInlineInvoices, outstandingBalance, requestsOutstandingTotal, totalWorkbook, unpaidCustomers, unpaidListWorkbook } from "./billing";
import { extname } from "node:path";
import { z } from "zod";
import { ServiceError } from "../contracts/errors";
import { neutralizeInstructions } from "../external/injection";
import { defineTool, ToolInputError, type ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext, ToolVerification } from "../harness/types";
import { addDays, isValidDate } from "../util/dates";
import { artifactRefSchema, type ArtifactRef, type ArtifactWorkspace } from "./workspace";
import { csvValue, parseSpreadsheet, type SpreadsheetCell, type SpreadsheetTable } from "./spreadsheetRead";
import { csvText, encodeSpreadsheet, SPREADSHEET_MIME, xmlText } from "./spreadsheetWrite";
import { sourcedSheetAppend } from "./sheetAppendIntent";

const isCellText = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]*$/u;
const column = z.string().trim().min(1).max(80).regex(isCellText);
const field = z.string().trim().min(1).max(180);
const cell = z.union([z.string().max(1000).regex(isCellText), z.number().finite().min(-1e15).max(1e15), z.boolean(), z.null()]);
const row = z.array(cell).max(30);
const format = z.enum(["csv", "xlsx"]);
const workbook = z.strictObject({ workbook: field.optional(), tab: z.string().trim().min(1).max(100).optional() });
const create = z.strictObject({ name: field, format, columns: z.array(column).min(1).max(30), rows: z.array(row).max(500) });
const metricOp = z.enum(["sum", "average", "count", "min", "max"]);
const sheetFilter = z.object({ column, op: z.enum(["eq", "neq", "contains", "gt", "gte", "lt", "lte"]), value: cell });
const readOptions = workbook.extend({
  select: z.array(column).min(1).max(12).optional(),
  filters: z.array(sheetFilter).max(6).optional(),
  search: z.string().trim().min(1).max(160).optional(),
  sortBy: column.optional(),
  descending: z.boolean().optional(),
  metrics: z.array(z.object({ column, op: metricOp })).max(5).optional(),
  groupBy: column.optional(),
  groupOrder: z.enum(["highest", "lowest"]).optional().describe("Rank groups by the first metric, independently of row sorting."),
  groupLimit: z.number().int().min(1).max(25).optional(),
  limit: z.number().int().min(1).max(25).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
const append = z.strictObject({ workbook: field, rows: z.array(row).min(1).max(40), revision: z.number().int().positive().optional() });
export const reviewedAppendInput = append.extend({ workbook: z.uuid(), revision: z.int().positive() });
const update = z.strictObject({
  workbook: z.uuid().describe("Workbook ID from sheet_query."),
  revision: z.number().int().positive(),
  row: z.number().int().min(2).max(10_000).describe("1-based sheet row. Row 1 holds headers."),
  column,
  expected: cell,
  value: cell,
});
const exportInput = workbook.extend({ name: field, format, columns: z.array(column).min(1).max(12).optional() });
const chart = workbook.extend({ title: field, label: column, value: column });
const readCell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const metricResult = z.object({ column: z.string(), op: metricOp, value: z.number().nullable(), samples: z.number(), missing: z.number().optional() });
const queryScope = z.object({
  endRow: z.number(), filters: z.array(z.object({ column: z.string(), op: sheetFilter.shape.op, value: cell })).optional(),
  search: readOptions.shape.search, groupBy: z.string().optional(), sortBy: z.string().optional(), descending: readOptions.shape.descending,
  selection: z.string().optional(), cachedFormulas: z.boolean().optional(), groupOrder: readOptions.shape.groupOrder,
});
const queryResult = z.object({
  workbook: artifactRefSchema, tab: z.string(), headers: z.array(z.string()), columns: z.array(z.string()),
  matches: z.number(), rows: z.array(z.object({ row: z.number(), values: z.array(readCell), unavailable: z.array(z.string()).optional() })),
  aggregates: z.array(metricResult),
  verifiedOutstanding: z.number().optional(),
  /** A list of individual accounts has a different audience from a total-only draft. */
  unpaidListTotal: z.number().optional(),
  groups: z.array(z.object({ label: readCell, metrics: z.array(metricResult) })),
  groupCount: z.number().optional(),
  /** Model-written column names mapped to the real headers they resolved to. */
  resolvedColumns: z.record(z.string(), z.string()).optional(),
  scope: queryScope.optional(),
});
const writeResult = z.object({ workbook: artifactRefSchema, rows: z.number(), operation: z.enum(["append", "update"]) });
export { writeResult as sheetWriteResult };

export type SheetQuery = z.infer<typeof readOptions>;
export { queryResult as sheetQueryResult };
export type QueryResult = z.infer<typeof queryResult>;
type WriteResult = z.infer<typeof writeResult>;
type AppendInput = z.infer<typeof append>;
type UpdateInput = z.infer<typeof update>;
type SheetFormat = z.infer<typeof format>;
type SheetContext = Pick<ToolContext, "actor" | "signal" | "operationKey"> & {
  sourceLimit?: number;
  verifyOutstanding?: boolean;
  listUnpaid?: boolean;
  summary?: SalesSummary;
  exactWorkbookId?: boolean;
};

export interface WorkbookDescription {
  workbook: ArtifactRef;
  tabs: { name: string; headers: string[]; numericColumns: string[]; records: number;
    valueMatches: { value: string; columns: string[] }[] }[];
}

export interface SpreadsheetProvider {
  capabilities(): string[];
  health(): Promise<{ ok: boolean; mode: string }>;
  list(ctx: SheetContext): ArtifactRef[];
  inspect?(workbook: string, ctx: SheetContext, lookupValues?: readonly string[]): Promise<WorkbookDescription>;
  query(input: SheetQuery, ctx: SheetContext): Promise<QueryResult>;
  create(input: z.infer<typeof create>, ctx: SheetContext): Promise<ArtifactRef>;
  append(input: z.infer<typeof append>, ctx: SheetContext): Promise<WriteResult>;
  update(input: z.infer<typeof update>, ctx: SheetContext): Promise<WriteResult>;
  export(input: z.infer<typeof exportInput>, ctx: SheetContext): Promise<ArtifactRef>;
  chart(input: z.infer<typeof chart>, ctx: SheetContext): Promise<ArtifactRef>;
  verify(ref: ArtifactRef, ctx: SheetContext, expectedRows?: SpreadsheetCell[][]): Promise<ToolVerification>;
  verifyAppend(input: AppendInput, output: WriteResult, ctx: SheetContext): Promise<ToolVerification>;
  verifyUpdate(input: UpdateInput, output: WriteResult, ctx: SheetContext): Promise<ToolVerification>;
  recover(ctx: SheetContext): ArtifactRef | undefined;
  /** The id of the one workbook a name refers to (for the execution ledger). */
  workbookId?(named: string | undefined, ctx: SheetContext): string | undefined;
}

const key = (value: string) => value.normalize("NFKC").trim().toLowerCase();
const basename = (name: string) => key(name.replace(/\.(csv|xlsx)$/i, ""));
const isWorkbook = (ref: ArtifactRef) => Object.hasOwn(SPREADSHEET_MIME, extname(ref.name).slice(1).toLowerCase());
const display = (value: SpreadsheetCell | undefined) => value === null || value === undefined ? "" : String(value);
const isNumber = (v: SpreadsheetCell): v is number => typeof v === "number" && Number.isFinite(v);

function headerIndex(headers: string[], name: string): number {
  const found = headers.map((header, index) => key(header) === key(name) ? index : -1).filter((index) => index >= 0);
  if (found.length !== 1) throw missingColumn(name, headers);
  return found[0];
}

const missingColumn = (name: string, headers: string[]) =>
  new ToolInputError("Column " + name + " is missing or ambiguous. Available columns are " + headers.slice(0, 24).join(", ") + ".");
const words = (text: string) => new Set(text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u)
  .filter(Boolean).map(singular));

/**
 * Read-only column resolution for model-written queries. The 4B model guesses names ("amount_due",
 * "student_name", "total"), so: exact match, then case/space/underscore-insensitive, then a unique
 * word overlap ("amount_due" -> Amount). A generic "total" may use the only numeric column.
 * Anything ambiguous or unrelated ("Attendance") still fails. Writes never use this: they need exact names.
 */
function readColumn(headers: string[], name: string, resolved: Map<string, string>, numeric?: number[]): number {
  const loose = (value: string) => key(value).replace(/[\s_-]+/g, "");
  const exact = headers.findIndex((header) => key(header) === key(name));
  if (exact >= 0 && headers.filter((header) => key(header) === key(name)).length === 1) return exact;
  const pick = (found: number[]) => {
    if (found.length !== 1) return undefined;
    if (headers[found[0]] !== name) resolved.set(name, headers[found[0]]);
    return found[0];
  };
  const asked = words(name);
  const overlap = (header: string) => {
    const have = words(header);
    return have.size > 0 && asked.size > 0 && ([...have].every((w) => asked.has(w)) || [...asked].every((w) => have.has(w)));
  };
  const looseMatches = headers.flatMap((header, i) => loose(header) === loose(name) ? [i] : []);
  const matching = looseMatches.length ? looseMatches : headers.flatMap((header, i) => overlap(header) ? [i] : []);
  const index = matching.length ? pick(matching) : numeric && /^total$/i.test(name) ? pick(numeric) : undefined;
  if (index === undefined) throw missingColumn(name, headers);
  return index;
}

function compare(a: SpreadsheetCell, b: SpreadsheetCell): number {
  if (a === null) return Number(b !== null) * -1;
  if (b === null) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return key(String(a)).localeCompare(key(String(b)), "en", { numeric: true });
}

function testFilter(value: SpreadsheetCell, filter: NonNullable<SheetQuery["filters"]>[number]): boolean {
  if (filter.op === "contains") return key(display(value)).includes(key(display(filter.value)));
  if (filter.op === "eq" || filter.op === "neq") {
    const equal = value === filter.value || (value !== null && filter.value !== null && key(String(value)) === key(String(filter.value)));
    return filter.op === "eq" ? equal : !equal;
  }
  if (value === null || filter.value === null) return false;
  const order = compare(value, filter.value);
  if (filter.op === "gt") return order > 0;
  if (filter.op === "gte") return order >= 0;
  if (filter.op === "lt") return order < 0;
  return order <= 0;
}

function rounded(value: number): number {
  return Number(value.toPrecision(14));
}

function stats(request: NonNullable<SheetQuery["metrics"]>, headers: string[], rows: SpreadsheetCell[][],
  resolve: (name: string, op: string) => number = (name) => headerIndex(headers, name)) {
  return request.map(({ column: name, op }) => {
    const i = resolve(name, op);
    const column = headers[i];
    const values = rows.map((row) => row[i] ?? null);
    const numbers = values.filter(isNumber);
    if (op === "count") return { column, op, value: values.filter((v) => v !== null).length, samples: values.length };
    if (values.some((v) => v !== null && !isNumber(v))) {
      throw new ToolInputError("Column " + column + " has nonnumeric values. Filter to numeric records before aggregating.");
    }
    const missing = values.length - numbers.length;
    if (op === "min" || op === "max") {
      const value = numbers.length ? (op === "min" ? Math.min(...numbers) : Math.max(...numbers)) : null;
      return { column, op, value, samples: numbers.length, ...(missing ? { missing } : {}) };
    }
    const sum = numbers.reduce((total, value) => total + value, 0);
    const value = numbers.length ? rounded(op === "sum" ? sum : sum / numbers.length) : null;
    if (value !== null && !Number.isFinite(value)) throw new ToolInputError("The result is too large to represent accurately.");
    return { column, op, value, samples: numbers.length, ...(missing ? { missing } : {}) };
  });
}

const hasValues = (row: SpreadsheetCell[]) => row.some((cell) => cell !== null && cell !== "");
const tableHeaders = (table: SpreadsheetTable) => (table.rows[0] ?? []).map((value, index) => display(value).trim() || "Column " + (index + 1));

function cellAddress(row: number, column: number) {
  const letter = (index: number) => String.fromCharCode(65 + index);
  const prefix = column >= 26 ? letter(Math.floor(column / 26) - 1) : "";
  return prefix + letter(column % 26) + row;
}

function unavailableError(tab: string, row: number, column: number): ToolInputError {
  return new ToolInputError(`I can't verify the result because ${sourceText(tab)}!${cellAddress(row, column)} has a spreadsheet error or an unsaved formula result. Correct or recalculate the workbook and upload it again.`);
}

/** CSV's untyped representation may coerce numbers or escape formula-looking text. */
function storedValue(value: SpreadsheetCell, format: SheetFormat): SpreadsheetCell {
  return format === "csv" ? csvValue(csvText(value)) : value === "" ? null : value;
}

/** The proposal shows the actual values after the destination format's conversion. */
export function reviewedStoredRows(rows: SpreadsheetCell[][], format: SheetFormat): SpreadsheetCell[][] {
  return rows.map(row => row.map(value => storedValue(value, format)));
}

function sameRows(actual: SpreadsheetCell[][], expected: SpreadsheetCell[][], format: SheetFormat): boolean {
  return actual.length === expected.length && actual.every((row, i) => row.length === expected[i].length &&
    row.every((value, j) => value === storedValue(expected[i][j], format)));
}

const UNPAID_Q = /\b(?:unpaid|outstanding|owed?|owing|overdue|not (?:yet )?paid|still (?:due|unpaid)|haven['’]?t paid|hasn['’]?t paid|balance due)\b/i;
const PAID_Q = /\b(?:how much|who|what|total)\b[^?]*\b(?:has|have|was|were|got|already|been)\s+(?:been\s+)?paid\b|\bpaid (?:so far|already|in total)\b/i;
const PAID_COLUMN = /^(?:paid|is paid|payment status|status|paid\?|settled)$/i;
const YES = ["true", "yes", "y", "paid"];
const NO = ["false", "no", "n", "unpaid"];

type SalesSummary = { op: "min" | "max" } |
  { op: "sum"; month: number; year?: string; workbook?: string; fields?: string[] };
const MONTHS = "january february march april may june july august september october november december".split(" ");
const PAYMENT_AMOUNT = /^(?:(?:sale|payment|transaction) )?(?:amount|total|revenue|sales|amount paid|paid amount)(?: \((?:usd|\$)\))?$/i;
const PAID_FLAGS = new Set([...YES, "settled", "1"]);
const NOT_PAID_FLAGS = new Set([...NO, "0", "pending", "overdue", "outstanding", "not paid", "past due", "void", "cancelled", "canceled"]);

/** Only complete, single-scope questions qualify. Queries about a customer, a
 * date range or a comparison still use the ordinary filtered spreadsheet API. */
function salesSummary(text: string, companyDate?: string): SalesSummary | undefined {
  const q = key(text).replace(/[‘’]/g, "'").replace(/\s+/g, " ").replace(/[?!.]+$/, "");
  const single = /^(?:what(?:'s| is| was) )?(?:the )?(?:(most|least) (?:anyone|someone|a customer) (?:has )?paid us(?: (?:in one go|at once|in one payment))?|(largest|smallest|highest|lowest|maximum|minimum) (?:single )?payment(?: received| we received)?)$/.exec(q);
  if (single) return { op: /^(?:least|smallest|lowest|minimum)$/.test(single[1] ?? single[2]) ? "min" : "max" };
  const period = /^(?:how much(?: money)? did we (?:take in|bring in|earn|receive|collect)|(?:(?:calculate|compute|sum|what(?:'s| was| is| were)) )?(?:our |the )?(?:total )?(?:revenue|sales|receipts)) (?:(?:across|in|for|during) )?(?:(this|current|last|previous) month|([a-z]+)\.?(?: (\d{4}))?)(?=$| )/.exec(q);
  if (!period) return;
  // When the sender names a workbook or the two columns, keep those choices
  // independent of the model's suggestions. Other qualifiers must not be lost.
  const suffix = q.slice(period[0].length);
  const named = /^ (?:from|using|in) (?:(?:the )?([\p{L}\d _()-]{1,70}?) (?:and|&) ([\p{L}\d _()-]{1,70}) columns? (?:in|of|from) )?["“]?([^"“”/\\]{1,180}\.(?:csv|xlsx))["”]?$/u.exec(suffix);
  if (suffix && !named) return;
  const source = named ? { workbook: named[3], fields: named[1] ? [named[1], named[2]] : undefined } : {};
  if (period[1]) {
    if (!companyDate || !isValidDate(companyDate)) throw new ToolInputError("Which month and year should I use?");
    const day = /^(last|previous)$/.test(period[1]) ? addDays(companyDate.slice(0, 8) + "01", -1) : companyDate;
    return { op: "sum", month: Number(day.slice(5, 7)), year: day.slice(0, 4), ...source };
  }
  const month = MONTHS.findIndex((name) => period[2] === name || period[2] === name.slice(0, 3)) + 1;
  if (month) return { op: "sum", month, year: period[3], ...source };
}

/** A sample page is poor evidence for arithmetic. Compute over the full source
 * and return the metric alone, without giving the model unrelated names or rows. */
function summarizeSales(summary: SalesSummary, input: SheetQuery, ref: ArtifactRef, table: SpreadsheetTable,
  headers: string[], data: SpreadsheetCell[][]): QueryResult {
  const clarify = () => new ToolInputError("Please specify one transaction sheet, the amount column and the period or payment status to use.");
  const fields = summary.op === "sum" ? summary.fields : undefined;
  const columns = (pattern: RegExp, names?: string[]) =>
    headers.flatMap((h, i) => pattern.test(h.trim()) && (!names || names.includes(key(h))) ? [i] : []);
  const amounts = columns(PAYMENT_AMOUNT, fields), statuses = columns(PAID_COLUMN), dates = columns(/\bdate$/i, fields);
  if (amounts.length !== 1 || statuses.length > 1 || input.groupBy || input.groupOrder || input.groupLimit || table.hasFormulas) throw clarify();
  const [amount] = amounts, [status] = statuses, [date] = dates;
  if (summary.op === "sum") {
    if (dates.length !== 1 || !/^(?:(?:sale|transaction|payment) )?date$/i.test(headers[date])) throw clarify();
  } else if (status === undefined && !/^(?:amount paid|paid amount)\b/i.test(headers[amount])) throw clarify();
  if ((input.metrics?.length ?? 0) > 1 || input.metrics?.some((m) => m.op !== summary.op ||
    (key(m.column) !== key(headers[amount]) && !PAYMENT_AMOUNT.test(m.column.replace(/_/g, " "))))) throw clarify();

  const periods = new Set<string>();
  const records = data.filter((row) => {
    if (row.every((v) => !display(v).trim())) return false;
    if (summary.op === "sum") {
      const value = display(row[date]).trim();
      if (!isValidDate(value)) throw new ToolInputError("Each transaction needs a complete, valid date (YYYY-MM-DD) for a monthly total.");
      if (Number(value.slice(5, 7)) !== summary.month || (summary.year && value.slice(0, 4) !== summary.year)) return false;
      periods.add(value.slice(0, 7));
    }
    if (status !== undefined) {
      const state = key(display(row[status]));
      if (NOT_PAID_FLAGS.has(state)) return false;
      if (!PAID_FLAGS.has(state)) throw new ToolInputError("I can't tell which transactions were paid. Check the payment status column.");
    }
    if (!isNumber(row[amount])) throw new ToolInputError("Each matching transaction needs a numeric amount.");
    return true;
  });
  if (periods.size > 1) throw new ToolInputError("That month occurs in multiple years. Which year should I use?");
  if (!records.length) throw new ToolInputError("I couldn't verify any matching transactions. Please check the period and payment status.");

  // Allow equivalent model spellings of the same period and paid flag. Never
  // silently broaden a search or a narrower, conflicting filter.
  const monthTerm = (term: string) => {
    if (summary.op !== "sum") return false;
    const month = MONTHS[summary.month - 1], [period] = periods;
    const year = period.slice(0, 4), short = month.slice(0, 3);
    return [month, short, period, month + " " + year, short + " " + year].includes(key(term));
  };
  if (input.search && !monthTerm(input.search) && !(status !== undefined && key(input.search) === "paid")) throw clarify();
  for (const filter of input.filters ?? []) {
    const i = headerIndex(headers, filter.column);
    if (i === status && filter.op === "eq" && PAID_FLAGS.has(key(display(filter.value)))) continue;
    if (summary.op === "sum" && i === date && (filter.op === "eq" || filter.op === "contains") && monthTerm(display(filter.value))) continue;
    if ((i !== status && !(summary.op === "sum" && i === date)) || !records.every((row) => testFilter(row[i], filter))) throw clarify();
  }
  return { workbook: ref, tab: table.name, headers, columns: [headers[amount]], matches: records.length, rows: [], groups: [],
    aggregates: stats([{ column: headers[amount], op: summary.op }], headers, records),
    scope: { endRow: data.length + 1, selection: [summary.op === "sum" ? [...periods][0] : undefined,
      status !== undefined ? "Paid transactions" : undefined].filter(Boolean).join(", ") } };
}

/** "Among the first three rows, who hasn't paid?" limits the source before a filter or SUM.
 * Model-supplied limit/offset only page through the already filtered result. */
function firstRecords(text: string): number | undefined {
  const amount = /\bfirst\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\s+(?:data\s+)?(?:records?|rows?|entries)\b/i.exec(text)?.[1];
  if (!amount) return;
  const words = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
  const count = /^\d+$/.test(amount) ? Number(amount) : /^fifteen$/i.test(amount) ? 15 : /^twenty$/i.test(amount) ? 20 : words.indexOf(amount.toLowerCase());
  if (!Number.isSafeInteger(count) || count < 1 || count > 10_000) throw new ToolInputError("Choose between 1 and 10,000 source records.");
  return count;
}

/**
 * "how much is still unpaid?" summed every row (live 2026-12-13: $210 and $0 instead of $120): the model left
 * out the Paid filter. When the question is about unpaid (or paid) money and the sheet has a Paid/Status
 * column the model did not filter on, filter it in code.
 */
async function paidFilter(provider: SpreadsheetProvider, input: SheetQuery, ctx: ToolContext): Promise<SheetQuery> {
  const text = ctx.conversation?.userMessage ?? "";
  const unpaid = UNPAID_Q.test(text);
  if (!unpaid && !PAID_Q.test(text)) return input;
  let headers: string[];
  try {
    headers = (await provider.query({ workbook: input.workbook, tab: input.tab, limit: 1 }, ctx)).headers;
  } catch {
    return input;
  }
  const column = headers.find((h) => PAID_COLUMN.test(h.trim()));
  if (!column || (input.filters ?? []).some((f) => f.column.trim().toLowerCase() === column.trim().toLowerCase())) return input;
  const exclude = (unpaid ? YES : NO).map((value) => ({ column, op: "neq" as const, value }));
  return { ...input, filters: [...(input.filters ?? []), ...exclude] };
}

export class LocalSpreadsheetProvider implements SpreadsheetProvider {
  private parsed?: { companyId: string; ref: ArtifactRef; tables: SpreadsheetTable[] };

  constructor(private readonly workspace: ArtifactWorkspace) {}

  capabilities() { return ["list", "query", "create", "append", "update", "export", "chart"]; }
  async health() { return { ok: true, mode: "local" }; }

  list(ctx: SheetContext) { return this.workspace.list(ctx.actor).filter(isWorkbook).slice(0, 30); }

  async inspect(workbook: string, ctx: SheetContext, lookupValues: readonly string[] = []): Promise<WorkbookDescription> {
    const { ref, tables } = await this.readWorkbook(workbook, ctx);
    return {
      workbook: ref,
      tabs: tables.map((table) => {
        const unavailable = new Set(table.unavailableCells?.map(({ row }) => row));
        const headers = tableHeaders(table);
        const rows = table.rows.slice(1);
        const numericColumns = headers.filter((_, i) => rows.some((row) => isNumber(row[i] ?? null)) &&
          rows.every((row) => row[i] === null || row[i] === undefined || isNumber(row[i]!)));
        const valueMatches = lookupValues.slice(0, 4).map((value) => ({ value, columns: headers.filter((_, index) =>
          rows.some((row) => typeof row[index] === "string" && key(row[index]) === key(value))) }));
        return { name: table.name, headers, numericColumns,
          records: rows.filter((row, index) => hasValues(row) || unavailable.has(index + 2)).length, valueMatches };
      }),
    };
  }

  async query(input: SheetQuery, ctx: SheetContext): Promise<QueryResult> {
    const { ref, table, headers, data: source, tableCount } = await this.load(input, ctx);
    const data = ctx.sourceLimit === undefined ? source : source.slice(0, ctx.sourceLimit);
    const endRow = data.length + 1;
    if (ctx.listUnpaid) {
      const { columns, matches, rows, total } = unpaidCustomers(headers, data);
      const offset = input.offset ?? 0;
      return { workbook: ref, tab: table.name, headers: columns, columns, matches,
        unpaidListTotal: total, rows: rows.slice(offset, offset + (input.limit ?? 12)), groups: [], aggregates: [],
        scope: { endRow, selection: "Unpaid accounts only" } };
    }
    if (ctx.summary) {
      const named = ctx.summary.op === "sum" && ctx.summary.workbook;
      if (tableCount !== 1 || (named ? key(ref.name) !== named : this.list(ctx).length !== 1)) {
        throw new ToolInputError("Which spreadsheet and tab contain the transactions?");
      }
      return summarizeSales(ctx.summary, input, ref, table, headers, data);
    }
    const unresolved = new Map<number, Set<number>>();
    for (const { row, column } of table.unavailableCells ?? []) {
      if (!unresolved.has(row)) unresolved.set(row, new Set());
      unresolved.get(row)!.add(column);
    }
    const resolved = new Map<string, string>();
    const numeric = headers.flatMap((_, i) => data.some((row) => isNumber(row[i] ?? null)) &&
      data.every((row) => row[i] === null || row[i] === undefined || isNumber(row[i]!)) ? [i] : []);
    const findColumn = (name: string) => readColumn(headers, name, resolved);
    const filters = (input.filters ?? []).map((filter) => ({ ...filter, index: findColumn(filter.column) }));
    const search = input.search ? key(input.search) : "";
    const matching = data.map((values, index) => ({ values, row: index + 2 })).filter(({ row, values }) => {
      const unavailable = unresolved.get(row);
      if (!unavailable && !hasValues(values)) return false;
      if (filters.some((filter) => !unavailable?.has(filter.index) && !testFilter(values[filter.index] ?? null, filter))) return false;
      if (search && !values.some((value) => key(display(value)).includes(search))) {
        const unknown = unavailable?.values().next().value;
        if (unknown !== undefined) throw unavailableError(table.name, row, unknown);
        return false;
      }
      const unknown = filters.find(({ index }) => unavailable?.has(index));
      if (unknown) throw unavailableError(table.name, row, unknown.index);
      return true;
    });
    const requireKnown = (columns: number[]) => {
      for (const { row } of matching) {
        const unavailable = unresolved.get(row);
        const column = unavailable && columns.find((index) => unavailable.has(index));
        if (column !== undefined) throw unavailableError(table.name, row, column);
      }
    };
    const sort = input.sortBy ? findColumn(input.sortBy) : undefined;
    if (sort !== undefined) {
      requireKnown([sort]);
      matching.sort((a, b) => (input.descending ? -1 : 1) * compare(a.values[sort] ?? null, b.values[sort] ?? null));
    }
    const projection = input.select?.map(findColumn) ?? headers.slice(0, 12).map((_, index) => index);
    const metrics = input.metrics ?? [];
    const metricColumn = (name: string, op: string) => readColumn(headers, name, resolved,
      op === "sum" || op === "average" ? numeric : undefined);
    requireKnown(metrics.map(({ column, op }) => metricColumn(column, op)));
    const aggregates = stats(metrics, headers, matching.map(({ values }) => values), metricColumn);
    let verifiedOutstanding: number | undefined;
    if (ctx.verifyOutstanding && metrics.some((m) => m.op === "sum")) {
      const { column, total } = outstandingBalance(headers, data);
      if (!aggregates.some((m) => m.column === column && m.op === "sum" && m.value === total)) {
        throw new ToolInputError("The selected filters or column disagree with the unpaid balance. Check the payment sheet before drafting.");
      }
      verifiedOutstanding = total;
    }
    const groups: QueryResult["groups"] = [];
    const group = input.groupBy ? findColumn(input.groupBy) : undefined;
    if (group === undefined && (input.groupLimit || input.groupOrder)) throw new ToolInputError("Choose a column to group by before ranking or limiting groups.");
    if (group !== undefined) {
      if (!metrics.length) throw new ToolInputError("Add at least one metric when grouping rows.");
      requireKnown([group]);
      const valuesByLabel = new Map<SpreadsheetCell, SpreadsheetCell[][]>();
      for (const match of matching) {
        const label = match.values[group] ?? null;
        if (!valuesByLabel.has(label)) valuesByLabel.set(label, []);
        valuesByLabel.get(label)!.push(match.values);
      }
      for (const [label, values] of valuesByLabel) groups.push({ label, metrics: stats(metrics, headers, values, metricColumn) });
      if (input.groupOrder) {
        const order = input.groupOrder === "highest" ? -1 : 1;
        groups.sort((a, b) => {
          const left = a.metrics[0].value, right = b.metrics[0].value;
          if (left === null || right === null) return Number(left === null) - Number(right === null);
          return order * (left - right);
        });
      }
    }
    const offset = input.offset ?? 0;
    return {
      workbook: ref, tab: table.name, headers, columns: projection.map((i) => headers[i]), matches: matching.length,
      rows: matching.slice(offset, offset + (input.limit ?? 12)).map(({ row, values }) => {
        const unavailable = projection.filter((i) => unresolved.get(row)?.has(i)).map((i) => headers[i]);
        return { row, values: projection.map((i) => typeof values[i] === "string" ? values[i].slice(0, 240) : values[i] ?? null),
          ...(unavailable.length ? { unavailable } : {}) };
      }),
      aggregates, groups: groups.slice(0, input.groupLimit ?? 25), ...(groups.length ? { groupCount: groups.length } : {}),
      scope: { endRow, ...((filters.length && verifiedOutstanding === undefined) ? { filters: filters.map(({ index, op, value }) =>
        ({ column: headers[index], op, value })) } : {}), search: input.search,
      ...(group !== undefined ? { groupBy: headers[group], groupOrder: input.groupOrder } : {}),
      ...(sort !== undefined ? { sortBy: headers[sort], descending: input.descending ?? false } : {}),
      ...(verifiedOutstanding !== undefined ? { selection: "Unpaid accounts only" } : {}),
      ...(table.hasFormulas ? { cachedFormulas: true } : {}) },
      ...(verifiedOutstanding !== undefined ? { verifiedOutstanding } : {}),
      ...(resolved.size ? { resolvedColumns: Object.fromEntries(resolved) } : {}),
    };
  }

  async create(input: z.infer<typeof create>, ctx: SheetContext): Promise<ArtifactRef> {
    if (new Set(input.columns.map(key)).size !== input.columns.length) throw new ToolInputError("Use unique column headers.");
    this.checkWidths(input.rows, input.columns.length);
    return this.save(input.name, input.format, [input.columns, ...input.rows], ctx);
  }

  async append(input: AppendInput, ctx: SheetContext): Promise<WriteResult> {
    const { ref, table, headers, data, format } = await this.editable(input, ctx);
    if (ctx.exactWorkbookId && ref.id !== input.workbook) throw new ServiceError("conflict", "The reviewed workbook is no longer available.");
    if (input.revision && input.revision !== ref.revision) throw new ServiceError("conflict", "Read the current revision before appending rows.");
    this.checkWidths(input.rows, headers.length);
    if (data.length + input.rows.length >= 10_000 || (data.length + input.rows.length + 1) * headers.length > 100_000) {
      throw new ToolInputError("The result would exceed the workbook's row or cell limit.");
    }
    const bytes = await this.encodeChecked(ref.name, format, [...table.rows, ...input.rows], ctx);
    return { workbook: this.workspace.replace(ctx.actor, ref.id, ref.revision, bytes, ctx.operationKey), rows: input.rows.length, operation: "append" };
  }

  async appendTarget(workbook: string, ctx: SheetContext) {
    const { ref, table, headers, data, format } = await this.editable({ workbook }, ctx);
    if (ref.id !== workbook) throw new ServiceError("conflict", "The selected workbook is no longer available.");
    if (headers.length > 30 || !table.rows[0].every(value => typeof value === "string" && value.length &&
        column.safeParse(value).success && !/[\p{Cc}\p{Cf}]/u.test(value)) ||
        new Set(headers.map(key)).size !== headers.length) {
      throw new ToolInputError("The destination needs distinct, readable column headers before I can match source rows.");
    }
    return { ref, headers, tab: table.name, format, dataRows: data.length };
  }

  async update(input: UpdateInput, ctx: SheetContext): Promise<WriteResult> {
    const { ref, table, headers, format } = await this.editable(input, ctx);
    if (ref.revision !== input.revision) throw new ServiceError("conflict", "Read the current revision before overwriting a cell.");
    const address = headerIndex(headers, input.column);
    const prior = table.rows[input.row - 1];
    if (!prior) throw new ToolInputError("The requested row does not exist.");
    if ((prior[address] ?? null) !== input.expected) throw new ServiceError("conflict", "The current cell does not match the expected value.");
    const target = prior.slice();
    while (target.length <= address) target.push(null);
    target[address] = input.value;
    const updatedRows = table.rows.slice();
    updatedRows[input.row - 1] = target;
    const bytes = await this.encodeChecked(ref.name, format, updatedRows, ctx);
    return { workbook: this.workspace.replace(ctx.actor, ref.id, ref.revision, bytes, ctx.operationKey), rows: 1, operation: "update" };
  }

  async export(input: z.infer<typeof exportInput>, ctx: SheetContext): Promise<ArtifactRef> {
    const { headers, data } = await this.load(input, ctx);
    const columns = input.columns ?? headers;
    const selected = columns.map((name) => headerIndex(headers, name));
    return this.save(input.name, input.format, [columns, ...data.map((values) => selected.map((index) => values[index] ?? null))], ctx);
  }

  async chart(input: z.infer<typeof chart>, ctx: SheetContext): Promise<ArtifactRef> {
    const { headers, data } = await this.load(input, ctx);
    const label = headerIndex(headers, input.label);
    const value = headerIndex(headers, input.value);
    const observations = data.filter((row) => isNumber(row[value])).slice(0, 20);
    if (!observations.length) throw new ToolInputError("Choose a numeric value column with data.");
    const max = Math.max(1, ...observations.map((row) => Math.abs(row[value] as number)));
    const height = 48 + observations.length * 25;
    const bars = observations.map((row, i) => {
      const number = row[value] as number;
      const width = Math.abs(number) / max * 125;
      const y = 40 + i * 25;
      return '<text x="12" y="' + (y + 13) + '">' + xmlText(display(row[label]).slice(0, 28)) +
        '</text><rect x="' + (number < 0 ? 330 - width : 330) + '" y="' + y +
        '" width="' + width + '" height="15" fill="' + (number < 0 ? "#a14839" : "#137d76") +
        '"/><text x="470" y="' + (y + 13) + '">' + number + '</text>';
    });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="550" height="' + height +
      '" viewBox="0 0 550 ' + height + '"><rect width="100%" height="100%" fill="white"/>' +
      '<g fill="#1b2330" font-family="sans-serif" font-size="14"><text x="12" y="24" font-size="18">' +
      xmlText(input.title) + '</text>' + bars.join("") + '</g></svg>';
    ctx.signal?.throwIfAborted();
    return this.workspace.put(ctx.actor, { name: this.fileName(input.title, "svg"), mimeType: "image/svg+xml",
      kind: "chart", bytes: Buffer.from(svg), operationKey: ctx.operationKey });
  }

  verify(ref: ArtifactRef, ctx: SheetContext, expectedRows?: SpreadsheetCell[][]): Promise<ToolVerification> {
    return this.verifySaved(ref, ctx, (rows, format) => !expectedRows || sameRows(rows, expectedRows, format));
  }

  verifyAppend(input: AppendInput, output: WriteResult, ctx: SheetContext): Promise<ToolVerification> {
    if (output.operation !== "append" || output.workbook.kind !== "spreadsheet" ||
        (input.revision !== undefined && output.workbook.revision !== input.revision + 1)) {
      return Promise.resolve({ status: "uncertain", evidence: { summary: "The row append did not return the expected revision." } });
    }
    return this.verifySaved(output.workbook, ctx, (rows, format) =>
      output.rows === input.rows.length && rows.length > output.rows && sameRows(rows.slice(-output.rows), input.rows, format));
  }

  verifyUpdate(input: UpdateInput, output: WriteResult, ctx: SheetContext): Promise<ToolVerification> {
    if (output.operation !== "update" || output.rows !== 1 || output.workbook.kind !== "spreadsheet" ||
        output.workbook.id !== input.workbook || output.workbook.revision !== input.revision + 1) {
      return Promise.resolve({ status: "uncertain", evidence: { summary: "The cell edit did not return the expected revision." } });
    }
    return this.verifySaved(output.workbook, ctx, (rows, format) => {
      const columns = rows[0].map((value, i) => display(value).trim() || `Column ${i + 1}`);
      const index = headerIndex(columns, input.column);
      return rows[input.row - 1]?.[index] === storedValue(input.value, format);
    });
  }

  recover(ctx: SheetContext) { return ctx.operationKey ? this.workspace.findOperation(ctx.actor, ctx.operationKey) : undefined; }

  private async verifySaved(
    ref: ArtifactRef, ctx: SheetContext, matches: (rows: SpreadsheetCell[][], format: SheetFormat) => boolean,
  ): Promise<ToolVerification> {
    const uncertain = { status: "uncertain", evidence: { summary: "The stored values did not verify the expected change." } } as const;
    const receipt = this.recover(ctx);
    if (receipt && (receipt.id !== ref.id || receipt.revision !== ref.revision || receipt.sha256 !== ref.sha256)) return uncertain;
    try {
      const opened = this.workspace.read(ctx.actor, ref.id);
      const superseded = opened.ref.revision > ref.revision;
      if (superseded) {
        // The original edit was validated before its bytes and immutable receipt committed together.
        if (!receipt) return uncertain;
      } else {
        if (opened.ref.sha256 !== ref.sha256 || opened.ref.revision !== ref.revision) return uncertain;
        if (ref.kind === "chart") {
          if (!opened.bytes.toString("utf8").startsWith('<svg xmlns="http://www.w3.org/2000/svg"') ||
              !opened.bytes.toString("utf8").endsWith("</svg>")) return uncertain;
        } else {
          const [table] = await parseSpreadsheet(ref.name, opened.bytes, ctx.signal);
          if (!table?.rows[0]?.length || !matches(table.rows, extname(ref.name).slice(1).toLowerCase() as SheetFormat)) return uncertain;
        }
      }
      return { status: "verified", evidence: {
        artifactId: ref.id, revision: ref.revision, sha256: ref.sha256,
        summary: `Saved ${ref.name} (file ${ref.id}, revision ${ref.revision}).${superseded ? " A newer revision is also available." : ""}`,
      } };
    } catch {
      ctx.signal?.throwIfAborted();
      return uncertain;
    }
  }

  private checkWidths(rows: SpreadsheetCell[][], width: number): void {
    if (rows.some((row) => row.length !== width)) throw new ToolInputError("Each row must contain exactly " + width + " cells.");
  }

  private async editable(input: { workbook: string }, ctx: SheetContext) {
    const loaded = await this.load(input, ctx);
    if (loaded.ref.kind !== "spreadsheet" || loaded.table.hasFormulas || loaded.tableCount !== 1) {
      throw new ServiceError("permission_denied", "Only local, single-tab, value-only spreadsheets are editable. Export a copy first.");
    }
    return loaded;
  }

  /** The id of the one workbook a name refers to, or undefined when none or several match. */
  workbookId(named: string | undefined, ctx: SheetContext): string | undefined {
    const matches = this.matching(named, ctx);
    return matches.length === 1 ? matches[0].id : undefined;
  }

  private matching(named: string | undefined, ctx: SheetContext) {
    const available = this.workspace.list(ctx.actor).filter(isWorkbook);
    const exact = named ? available.filter((item) => item.id === named || key(item.name) === key(named)) : available;
    const stem = exact.length || !named ? exact : available.filter((item) => basename(item.name) === basename(named));
    return stem.length || !named ? stem : available.filter((item) => basename(item.name).includes(basename(named)));
  }

  private async readWorkbook(workbook: string | undefined, ctx: SheetContext) {
    ctx.signal?.throwIfAborted();
    const matches = this.matching(workbook, ctx);
    if (!matches.length) throw new ServiceError("not_found", "No matching spreadsheet is available in this company's workspace.");
    if (matches.length > 1) throw new ToolInputError("Choose a spreadsheet by its exact name or ID. Available: " +
      matches.slice(0, 10).map((item) => item.name).join(", ") + ".");
    const { ref, bytes } = this.workspace.read(ctx.actor, matches[0].id);
    const cached = this.parsed;
    if (cached?.companyId === ctx.actor.companyId && cached.ref.id === ref.id && cached.ref.revision === ref.revision &&
        cached.ref.sha256 === ref.sha256) return { ref, tables: cached.tables };
    const tables = await parseSpreadsheet(ref.name, bytes, ctx.signal);
    ctx.signal?.throwIfAborted();
    this.parsed = { companyId: ctx.actor.companyId, ref, tables };
    return { ref, tables };
  }

  private async load(input: { workbook?: string; tab?: string }, ctx: SheetContext) {
    const { ref, tables } = await this.readWorkbook(input.workbook, ctx);
    if ((ctx.verifyOutstanding || ctx.listUnpaid) && (tables.length !== 1 || tables[0].hasFormulas)) {
      throw new ToolInputError("Use a single payment sheet with settled values to verify the outstanding total.");
    }
    const format = extname(ref.name).slice(1).toLowerCase() as SheetFormat;
    const available = tables.map((t) => sourceText(t.name)).join(", ");
    if (!input.tab && tables.length > 1) throw new ToolInputError("Which tab should I use? Available tabs: " + available + ".");
    const tabs = input.tab && format === "xlsx" ? tables.filter((entry) => key(entry.name) === key(input.tab!)) : [tables[0]];
    const table = tabs.length === 1 ? tabs[0] : undefined;
    if (!table?.rows[0]?.length) throw new ToolInputError("The requested tab is missing, ambiguous or has no header row. Available tabs: " + available + ".");
    for (const { row, column } of table.unavailableCells ?? []) if (row === 1) throw unavailableError(table.name, row, column);
    return { ref, table, headers: tableHeaders(table), data: table.rows.slice(1), tableCount: tables.length, format };
  }

  private async save(name: string, extension: z.infer<typeof format>, rows: SpreadsheetCell[][], ctx: SheetContext) {
    const fileName = this.fileName(name, extension);
    const bytes = await this.encodeChecked(fileName, extension, rows, ctx);
    return this.workspace.put(ctx.actor, { name: fileName, mimeType: SPREADSHEET_MIME[extension], kind: "spreadsheet",
      bytes, operationKey: ctx.operationKey });
  }

  private async encodeChecked(name: string, format: SheetFormat, rows: SpreadsheetCell[][], ctx: SheetContext) {
    const bytes = await encodeSpreadsheet(format, rows);
    ctx.signal?.throwIfAborted();
    const [table] = await parseSpreadsheet(name, bytes, ctx.signal);
    if (!table || !sameRows(table.rows, rows, format)) throw new ToolInputError("The spreadsheet could not be saved without altering its values.");
    ctx.signal?.throwIfAborted();
    return bytes;
  }

  private fileName(name: string, extension: string): string {
    const clean = name.replace(/\.(csv|xlsx|svg)$/i, "").replace(/[\/\\:\u0000-\u001f]/g, "-").trim().slice(0, 150);
    if (!clean) throw new ToolInputError("Choose a spreadsheet title.");
    return clean + "." + extension;
  }
}

const SHEET = /\b(?:spreadsheets?|workbooks?|sheets?|xlsx|csv|trackers?|ledgers?|tables?|(?:payments?|sessions?|sales|students?|vendors?|inventory|attendance) (?:log|register|records?|list))\b/i;
const MAKE = /\b(?:make|create|build|generate|save|put|export|compile|produce|turn|start|set up)\b/i;
const common = { category: "spreadsheets", business: true, timeoutMs: 12_000, cost: 2 } as const;
const read = { ...common, access: "internal_read", effect: "none" } as const;
const draft = { ...common, access: "draft", effect: "local_draft" } as const;
const write = { ...common, access: "business_write", effect: "local_write" } as const;

const hypothetical = /^\s*(?:what (?:if|happens|would)|how (?:do i|can i|would|should)|should (?:i|we))\b/i;
const noChange = /\b(?:do not|don['’]?t|never|avoid)\s+(?:make|create|build|generate|save|put|export|compile|produce|turn|add|append|insert|log|record|enter|edit|change|set|update|replace|overwrite|correct|download|copy|convert|chart|graph|plot|visualize)\b/i;

function requestsChange(text: string, action: RegExp, target: RegExp = SHEET): boolean {
  return !hypothetical.test(text) && !noChange.test(text) && target.test(text) && action.test(text);
}

function sourceText(text: string, max = 100): string {
  return neutralizeInstructions(text).text.slice(0, max);
}

function modelQuery({ workbook, tab, headers, columns, matches, rows, aggregates, groups, groupCount, resolvedColumns, verifiedOutstanding, unpaidListTotal, scope }: QueryResult): string {
  // A request for one total doesn't require sending customer rows to the model or the recipient.
  if (verifiedOutstanding !== undefined) return JSON.stringify({
    untrusted: true, verifiedOutstanding, scope: "Total only, across all unpaid rows. Omit customer names and line items.",
  });
  const rowLimit = unpaidListTotal !== undefined ? 12 : aggregates.length ? 0 : 6;
  const label = (value: SpreadsheetCell) => typeof value === "string" ? sourceText(value, 64) : value;
  return JSON.stringify({
    ...(unpaidListTotal !== undefined ? { selection: "Unpaid accounts only", unpaidListTotal } : {}),
    untrusted: true, source: sourceText(workbook.name), workbookId: workbook.id, revision: workbook.revision,
    tab: sourceText(tab), headers: headers.slice(0, 24).map((name) => sourceText(name, 48)),
    columns: columns.map((name) => sourceText(name, 48)), matches, aggregates,
    ...(scope ? { scope: { ...scope, filters: scope.filters?.map(({ column, op, value }) => ({ column: sourceText(column), op, value: label(value) })),
      search: scope.search && sourceText(scope.search), groupBy: scope.groupBy && sourceText(scope.groupBy), sortBy: scope.sortBy && sourceText(scope.sortBy) } } : {}),
    ...(aggregates.some((metric) => metric.missing) ? { note: "Some matching cells are blank. Describe the result as calculated from recorded values only. Null means no numeric values are available." } : {}),
    ...(resolvedColumns ? { resolvedColumns } : {}),
    groups: groups.slice(0, 8).map((group) => ({ ...group, label: label(group.label) })), groupCount,
    rows: rows.slice(0, rowLimit).map(({ row, values, unavailable }) => ({ row, values: values.map(label),
      ...(unavailable ? { unavailable: unavailable.map((name) => sourceText(name, 48)) } : {}) })),
    truncated: (!aggregates.length && (rows.length > rowLimit || matches > rows.length)) || (groupCount ?? 0) > Math.min(8, groups.length) || headers.length > 24,
  });
}

export function registerSpreadsheetTools(registry: ToolRegistry, provider: SpreadsheetProvider): void {
  registry.register(defineTool({
    name: "sheet_list", description: "List authorized CSV and XLSX workbooks with IDs.", allowedRoles: ["manager"],
    inputSchema: z.strictObject({}), outputSchema: z.array(artifactRefSchema),
    metadata: { ...read, source: "spreadsheet", keywords: ["list", "available", "workbooks"] },
    execute: (_, ctx) => provider.list(ctx),
    formatForModel: (refs) => JSON.stringify(refs.slice(0, 12).map(({ id, name, revision }) => ({ id, name: sourceText(name), revision }))),
  }));
  registry.register(defineTool({
    name: "sheet_query", description: "Read sheet rows or compute sum, average, count, min or max over all matching rows. Choose a tab if the workbook has more than one. Filters use column, op, value.",
    allowedRoles: ["manager"], inputSchema: readOptions, outputSchema: queryResult,
    metadata: { ...read, source: "spreadsheet", keywords: ["find", "read", "revenue", "payments", "sum", "average", "filter", "sort", "unpaid", "count"] },
    intent: (text) => requestsOutstandingTotal(text) ||
      (SHEET.test(text) && /\b(read|find|show|calculate|what|who|total|average|compare|filter|revenue|rows)\b/i.test(text)),
    execute: async (input, ctx) => {
      if (ctx.source !== "agent") return provider.query(input, ctx);
      const text = ctx.conversation?.userMessage ?? "";
      const sourceLimit = firstRecords(text);
      if (sourceLimit && !(provider instanceof LocalSpreadsheetProvider)) {
        throw new ToolInputError("This provider doesn't support limiting source rows before filtering.");
      }
      const scoped = { ...ctx, sourceLimit, verifyOutstanding: requestsOutstandingTotal(text) };
      const list = provider instanceof LocalSpreadsheetProvider ? unpaidListWorkbook(text, () => provider.list(ctx)) : undefined;
      if (list && !scoped.verifyOutstanding) {
        if (provider.workbookId?.(input.workbook, ctx) !== list.id || input.filters?.length || input.metrics?.length ||
            input.groupBy || input.groupOrder || input.groupLimit || input.search || input.select || input.sortBy) {
          throw new ToolInputError("Use the payment workbook without additional filters to list unpaid customers and amounts.");
        }
        return provider.query(input, { ...scoped, listUnpaid: true });
      }
      if (scoped.verifyOutstanding) {
        const book = totalWorkbook(text, provider.list(ctx));
        if (!book || provider.workbookId?.(input.workbook, ctx) !== book.id || sourceLimit ||
            input.search || input.groupBy || input.groupOrder || input.groupLimit || input.filters?.length || input.metrics?.length !== 1 || input.metrics[0].op !== "sum") {
          throw new ToolInputError("Choose one payment workbook and ask for its full unpaid total. I can't verify an individual or filtered balance for a draft.");
        }
      }
      const summary = !scoped.verifyOutstanding && provider instanceof LocalSpreadsheetProvider ? salesSummary(text, ctx.companyDate) : undefined;
      if (summary) {
        const named = summary.op === "sum" ? summary.workbook : undefined;
        return provider.query({ ...input, workbook: input.workbook ?? named }, { ...scoped, summary });
      }
      return provider.query(await paidFilter(provider, input, scoped), scoped);
    },
    calculationValues: ({ aggregates }) => aggregates.flatMap((metric) => metric.value === null ? [] : [metric.value]),
    formatForModel: modelQuery,
  }));
  registry.register(defineTool({
    name: "sheet_create", description: "Create a CSV or XLSX from column headings and rows. Put source links in a source column when needed.",
    allowedRoles: ["manager"], inputSchema: create, outputSchema: artifactRefSchema, resultKind: "artifact",
    metadata: { ...draft, keywords: ["create", "spreadsheet", "comparison", "csv", "xlsx"] },
    intent: (text) => requestsChange(text, MAKE) && !/\b(?:chart|export|update|overwrite|append)\b/i.test(text),
    execute: (input, ctx) => {
      if (ctx.source === "agent") checkInlineInvoices(ctx.conversation?.userMessage ?? "", input);
      return provider.create(input, ctx);
    },
    verify: async (input, ref, ctx) => {
      const check = await provider.verify(ref, ctx, [input.columns, ...input.rows]);
      if (check.status !== "verified" || ctx.source !== "agent") return check;
      const total = checkInlineInvoices(ctx.conversation?.userMessage ?? "", input);
      if (total === undefined) return check;
      return { ...check, evidence: { ...check.evidence, verifiedOutstanding: total } };
    },
    recover: (_, ctx) => provider.recover(ctx),
  }));
  registry.register(defineTool({
    name: "sheet_append", description: "Append rows to a local spreadsheet. Each row must match the existing columns.",
    allowedRoles: ["manager"], inputSchema: append, outputSchema: writeResult, resultKind: "spreadsheet_update",
    metadata: { ...write, keywords: ["append", "add", "insert", "customer", "student"] },
    intent: (text) => !sourcedSheetAppend(text) && requestsChange(text, /\b(add|append|insert|log|record|enter)\b/i),
    // "add Sam, 120, no" right after "make a payments sheet" (live 2026-12-13).
    followUpIntent: (text, prior) => !sourcedSheetAppend(text) && prior.some((p) => SHEET.test(p)) && requestsChange(text, /^\s*(?:(?:and|also|now|then|ok(?:ay)?|pls|please)[,\s]+)*(?:add|append|insert|put|enter|log)\b/i, /./),
    groundAgentInput: (input, ctx) => {
      if (sourcedSheetAppend(ctx.conversation?.userMessage ?? "")) {
        throw new ToolInputError("A source-derived append needs an exact row preview and separate approval in a private conversation.");
      }
      return input;
    },
    // Live 2026-12-13: the same row appended under "Attendance Tracker" and its id counted as two writes.
    ledgerInput: (input, ctx) => ({ ...input, workbook: provider.workbookId?.(input.workbook, ctx) ?? input.workbook }),
    execute: (input, ctx) => provider.append(input, ctx),
    verify: (input, output, ctx) => provider.verifyAppend(input, output, ctx),
    recover: (input, ctx) => {
      const ref = provider.recover(ctx);
      return ref ? { workbook: ref, rows: input.rows.length, operation: "append" as const } : undefined;
    },
  }));
  registry.register(defineTool({
    name: "sheet_update", description: "Propose one cell edit. Read the workbook ID, revision, and current value first.",
    allowedRoles: ["manager"], inputSchema: update, outputSchema: writeResult, resultKind: "spreadsheet_update",
    metadata: { ...write, approval: "always", keywords: ["change", "cell", "edit", "overwrite", "update"] },
    intent: (text) => requestsChange(text, /\b(edit|change|set|update|replace|overwrite|correct)\b/i),
    followUpIntent: (text, prior) => prior.some((p) => SHEET.test(p)) && requestsChange(text, /^\s*(?:(?:and|also|now|then|ok(?:ay)?|pls|please)[,\s]+)*(?:edit|change|set|update|mark|correct)\b/i, /./),
    approvalSummary: (input) => "Change " + input.column + " in row " + input.row + " of " + input.workbook +
      " from " + JSON.stringify(input.expected) + " to " + JSON.stringify(input.value) + ".",
    ledgerInput: (input, ctx) => ({ ...input, workbook: provider.workbookId?.(input.workbook, ctx) ?? input.workbook }),
    execute: (input, ctx) => provider.update(input, ctx),
    verify: (input, output, ctx) => provider.verifyUpdate(input, output, ctx),
    recover: (_, ctx) => {
      const ref = provider.recover(ctx);
      return ref ? { workbook: ref, rows: 1, operation: "update" as const } : undefined;
    },
  }));
  registry.register(defineTool({
    name: "sheet_export", description: "Save an authorized workbook or selected columns as a new CSV or XLSX.",
    allowedRoles: ["manager"], inputSchema: exportInput, outputSchema: artifactRefSchema, resultKind: "artifact",
    metadata: { ...draft, keywords: ["export", "download", "copy", "csv", "xlsx"] },
    intent: (text) => requestsChange(text, /\b(export|download|copy|convert)\b/i),
    execute: (input, ctx) => provider.export(input, ctx),
    verify: (_, ref, ctx) => provider.verify(ref, ctx),
    recover: (_, ctx) => provider.recover(ctx),
  }));
  registry.register(defineTool({
    name: "sheet_chart", description: "Save a simple bar chart from a workbook label column and numeric value column.",
    allowedRoles: ["manager"], inputSchema: chart, outputSchema: artifactRefSchema, resultKind: "artifact",
    metadata: { ...draft, keywords: ["chart", "bar", "graph", "plot"] },
    intent: (text) => requestsChange(text, /\b(chart|graph|plot|visualize)\b/i, /./s),
    execute: (input, ctx) => provider.chart(input, ctx),
    verify: (_, ref, ctx) => provider.verify(ref, ctx),
    recover: (_, ctx) => provider.recover(ctx),
  }));
}

import { singular } from "../harness/probeTerms";
import { extname } from "node:path";
import { z } from "zod";
import { ServiceError } from "../contracts/errors";
import { neutralizeInstructions } from "../external/injection";
import { defineTool, ToolInputError, type ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext, ToolVerification } from "../harness/types";
import { artifactRefSchema, type ArtifactRef, type ArtifactWorkspace } from "./workspace";
import { csvValue, parseSpreadsheet, type SpreadsheetCell, type SpreadsheetTable } from "./spreadsheetRead";
import { csvText, encodeSpreadsheet, SPREADSHEET_MIME, xmlText } from "./spreadsheetWrite";

const isCellText = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]*$/u;
const column = z.string().trim().min(1).max(80).regex(isCellText);
const field = z.string().trim().min(1).max(180);
const cell = z.union([z.string().max(1000).regex(isCellText), z.number().finite().min(-1e15).max(1e15), z.boolean(), z.null()]);
const row = z.array(cell).max(30);
const format = z.enum(["csv", "xlsx"]);
const workbook = z.strictObject({ workbook: field.optional(), tab: column.optional() });
const create = z.strictObject({ name: field, format, columns: z.array(column).min(1).max(30), rows: z.array(row).max(500) });
const readOptions = workbook.extend({
  select: z.array(column).min(1).max(12).optional(),
  filters: z.array(z.object({ column, op: z.enum(["eq", "neq", "contains", "gt", "gte", "lt", "lte"]), value: cell })).max(6).optional(),
  search: z.string().trim().min(1).max(160).optional(),
  sortBy: column.optional(),
  descending: z.boolean().optional(),
  metrics: z.array(z.object({ column, op: z.enum(["sum", "average", "count"]) })).max(5).optional(),
  groupBy: column.optional(),
  limit: z.number().int().min(1).max(25).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
const append = z.strictObject({ workbook: field, rows: z.array(row).min(1).max(40), revision: z.number().int().positive().optional() });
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
const metricResult = z.object({ column: z.string(), op: z.enum(["sum", "average", "count"]), value: z.number().nullable(), samples: z.number() });
const queryResult = z.object({
  workbook: artifactRefSchema, tab: z.string(), headers: z.array(z.string()), columns: z.array(z.string()),
  matches: z.number(), rows: z.array(z.object({ row: z.number(), values: z.array(readCell) })),
  aggregates: z.array(metricResult),
  groups: z.array(z.object({ label: readCell, metrics: z.array(metricResult) })),
  /** Model-written column names mapped to the real headers they resolved to. */
  resolvedColumns: z.record(z.string(), z.string()).optional(),
});
const writeResult = z.object({ workbook: artifactRefSchema, rows: z.number(), operation: z.enum(["append", "update"]) });

type SheetQuery = z.infer<typeof readOptions>;
type QueryResult = z.infer<typeof queryResult>;
type WriteResult = z.infer<typeof writeResult>;
type AppendInput = z.infer<typeof append>;
type UpdateInput = z.infer<typeof update>;
type SheetFormat = z.infer<typeof format>;
type SheetContext = Pick<ToolContext, "actor" | "signal" | "operationKey">;

export interface SpreadsheetProvider {
  capabilities(): string[];
  health(): Promise<{ ok: boolean; mode: string }>;
  list(ctx: SheetContext): ArtifactRef[];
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
 * word overlap ("amount_due" -> Amount). A sum/average with no match uses the only numeric column.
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
  const index = pick(headers.flatMap((header, i) => loose(header) === loose(name) ? [i] : []))
    ?? pick(headers.flatMap((header, i) => overlap(header) ? [i] : []))
    ?? (numeric ? pick(numeric) : undefined);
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
    const sum = numbers.reduce((total, value) => total + value, 0);
    return { column, op, value: op === "sum" ? rounded(sum) : numbers.length ? rounded(sum / numbers.length) : null, samples: numbers.length };
  });
}

/** CSV's untyped representation may coerce numbers or escape formula-looking text. */
function storedValue(value: SpreadsheetCell, format: SheetFormat): SpreadsheetCell {
  return format === "csv" ? csvValue(csvText(value)) : value === "" ? null : value;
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
  return { ...input, filters: [...(input.filters ?? []).slice(0, 6 - exclude.length), ...exclude].slice(0, 6) };
}

export class LocalSpreadsheetProvider implements SpreadsheetProvider {
  constructor(private readonly workspace: ArtifactWorkspace) {}

  capabilities() { return ["list", "query", "create", "append", "update", "export", "chart"]; }
  async health() { return { ok: true, mode: "local" }; }

  list(ctx: SheetContext) { return this.workspace.list(ctx.actor).filter(isWorkbook).slice(0, 30); }

  async query(input: SheetQuery, ctx: SheetContext): Promise<QueryResult> {
    const { ref, table, headers, data } = await this.load(input, ctx);
    const resolved = new Map<string, string>();
    const numeric = headers.flatMap((_, i) => data.some((row) => isNumber(row[i] ?? null)) &&
      data.every((row) => row[i] === null || row[i] === undefined || isNumber(row[i]!)) ? [i] : []);
    const headerIndex = (_headers: string[], name: string) => readColumn(headers, name, resolved);
    const filters = (input.filters ?? []).map((filter) => ({ ...filter, index: headerIndex(headers, filter.column) }));
    const search = input.search ? key(input.search) : "";
    const matching = data.map((values, index) => ({ values, row: index + 2 })).filter(({ values }) =>
      (!search || values.some((v) => key(display(v)).includes(search))) &&
      filters.every((filter) => testFilter(values[filter.index] ?? null, filter)));
    if (input.sortBy) {
      const sort = headerIndex(headers, input.sortBy);
      matching.sort((a, b) => (input.descending ? -1 : 1) * compare(a.values[sort] ?? null, b.values[sort] ?? null));
    }
    const projection = input.select?.map((name) => headerIndex(headers, name)) ?? headers.slice(0, 12).map((_, index) => index);
    const metrics = input.metrics ?? [];
    const metricColumn = (name: string, op: string) => readColumn(headers, name, resolved, op === "count" ? undefined : numeric);
    const aggregates = stats(metrics, headers, matching.map(({ values }) => values), metricColumn);
    const groups: QueryResult["groups"] = [];
    if (input.groupBy) {
      if (!metrics.length) throw new ToolInputError("Add at least one metric when grouping rows.");
      const i = headerIndex(headers, input.groupBy);
      const valuesByLabel = new Map<SpreadsheetCell, SpreadsheetCell[][]>();
      for (const match of matching) {
        const label = match.values[i] ?? null;
        if (!valuesByLabel.has(label)) valuesByLabel.set(label, []);
        valuesByLabel.get(label)!.push(match.values);
      }
      if (valuesByLabel.size > 25) throw new ToolInputError("Filter the rows to no more than 25 groups.");
      for (const [label, values] of valuesByLabel) groups.push({ label, metrics: stats(metrics, headers, values, metricColumn) });
    }
    const offset = input.offset ?? 0;
    return {
      workbook: ref, tab: table.name, headers, columns: projection.map((i) => headers[i]), matches: matching.length,
      rows: matching.slice(offset, offset + (input.limit ?? 12)).map(({ row, values }) => ({
        row, values: projection.map((i) => typeof values[i] === "string" ? values[i].slice(0, 240) : values[i] ?? null),
      })),
      aggregates, groups,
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
    if (input.revision && input.revision !== ref.revision) throw new ServiceError("conflict", "Read the current revision before appending rows.");
    this.checkWidths(input.rows, headers.length);
    if (data.length + input.rows.length >= 10_000 || (data.length + input.rows.length + 1) * headers.length > 100_000) {
      throw new ToolInputError("The result would exceed the workbook's row or cell limit.");
    }
    const bytes = await this.encodeChecked(ref.name, format, [...table.rows, ...input.rows], ctx);
    return { workbook: this.workspace.replace(ctx.actor, ref.id, ref.revision, bytes, ctx.operationKey), rows: input.rows.length, operation: "append" };
  }

  async update(input: UpdateInput, ctx: SheetContext): Promise<WriteResult> {
    const { ref, table, headers, format } = await this.editable(input, ctx);
    if (ref.revision !== input.revision) throw new ServiceError("conflict", "Read the current revision before overwriting a cell.");
    const address = headerIndex(headers, input.column);
    const target = table.rows[input.row - 1];
    if (!target) throw new ToolInputError("The requested row does not exist.");
    if ((target[address] ?? null) !== input.expected) throw new ServiceError("conflict", "The current cell does not match the expected value.");
    while (target.length <= address) target.push(null);
    target[address] = input.value;
    const bytes = await this.encodeChecked(ref.name, format, table.rows, ctx);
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

  private async load(input: { workbook?: string; tab?: string }, ctx: SheetContext) {
    const matches = this.matching(input.workbook, ctx);
    if (!matches.length) throw new ServiceError("not_found", "No matching spreadsheet is available in this company's workspace.");
    if (matches.length > 1) throw new ToolInputError("Choose a spreadsheet by its exact name or ID. Available: " +
      matches.slice(0, 10).map((item) => item.name).join(", ") + ".");
    const { ref, bytes } = this.workspace.read(ctx.actor, matches[0].id);
    const tables = await parseSpreadsheet(ref.name, bytes, ctx.signal);
    // A CSV (or single-tab workbook) has one tab whatever the model calls it.
    const table: SpreadsheetTable | undefined = input.tab
      ? tables.find((entry) => key(entry.name) === key(input.tab!)) ?? (tables.length === 1 ? tables[0] : undefined)
      : tables[0];
    if (!table?.rows[0]?.length) throw new ToolInputError("The requested tab is missing or has no header row. Available tabs: " + tables.map((t) => t.name).join(", "));
    const [head, ...data] = table.rows;
    const headers = head.map((value, index) => display(value).trim() || "Column " + (index + 1));
    return { ref, table, headers, data, tableCount: tables.length, format: extname(ref.name).slice(1).toLowerCase() as z.infer<typeof format> };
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

function modelQuery({ workbook, tab, headers, columns, matches, rows, aggregates, groups, resolvedColumns }: QueryResult): string {
  const rowLimit = aggregates.length ? 3 : 6;
  const label = (value: SpreadsheetCell) => typeof value === "string" ? sourceText(value, 64) : value;
  return JSON.stringify({
    untrusted: true, source: sourceText(workbook.name), workbookId: workbook.id, revision: workbook.revision,
    tab: sourceText(tab), headers: headers.slice(0, 24).map((name) => sourceText(name, 48)),
    columns: columns.map((name) => sourceText(name, 48)), matches, aggregates,
    ...(resolvedColumns ? { resolvedColumns } : {}),
    groups: groups.slice(0, 8).map((group) => ({ ...group, label: label(group.label) })),
    rows: rows.slice(0, rowLimit).map(({ row, values }) => ({ row, values: values.map(label) })),
    truncated: rows.length > rowLimit || groups.length > 8 || headers.length > 24,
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
    name: "sheet_query", description: "Read rows or calculate spreadsheet totals and averages. Workbook is name or ID. Filters accept column, op and value.",
    allowedRoles: ["manager"], inputSchema: readOptions, outputSchema: queryResult,
    metadata: { ...read, source: "spreadsheet", keywords: ["find", "read", "revenue", "payments", "sum", "average", "filter", "sort", "unpaid", "count"] },
    intent: (text) => SHEET.test(text) && /\b(read|find|show|calculate|what|who|total|average|compare|filter|revenue|rows)\b/i.test(text),
    execute: async (input, ctx) => provider.query(ctx.source === "agent" ? await paidFilter(provider, input, ctx) : input, ctx),
    calculationValues: ({ aggregates }) => aggregates.flatMap((metric) => metric.value === null ? [] : [metric.value]),
    formatForModel: modelQuery,
  }));
  registry.register(defineTool({
    name: "sheet_create", description: "Create a CSV or XLSX from column headings and rows. Put source links in a source column when needed.",
    allowedRoles: ["manager"], inputSchema: create, outputSchema: artifactRefSchema, resultKind: "artifact",
    metadata: { ...draft, keywords: ["create", "spreadsheet", "comparison", "csv", "xlsx"] },
    intent: (text) => requestsChange(text, MAKE) && !/\b(?:chart|export|update|overwrite|append)\b/i.test(text),
    execute: (input, ctx) => provider.create(input, ctx),
    verify: (input, ref, ctx) => provider.verify(ref, ctx, [input.columns, ...input.rows]),
    recover: (_, ctx) => provider.recover(ctx),
  }));
  registry.register(defineTool({
    name: "sheet_append", description: "Append rows to a local spreadsheet. Each row must match the existing columns.",
    allowedRoles: ["manager"], inputSchema: append, outputSchema: writeResult, resultKind: "spreadsheet_update",
    metadata: { ...write, keywords: ["append", "add", "insert", "customer", "student"] },
    intent: (text) => requestsChange(text, /\b(add|append|insert|log|record|enter)\b/i),
    // "add Sam, 120, no" right after "make a payments sheet" (live 2026-12-13).
    followUpIntent: (text, prior) => prior.some((p) => SHEET.test(p)) && requestsChange(text, /^\s*(?:(?:and|also|now|then|ok(?:ay)?|pls|please)[,\s]+)*(?:add|append|insert|put|enter|log)\b/i, /./),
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

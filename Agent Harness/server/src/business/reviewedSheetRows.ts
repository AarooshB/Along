import { parse } from "csv-parse/sync";
import { neutralizeInstructions, REMOVED_MARKER } from "../external/injection";
import { ToolInputError } from "../harness/toolRegistry";
import { csvValue, type SpreadsheetCell } from "./spreadsheetRead";

const headerKey = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const moneyHeader = /^(?:(?:invoice|payment|outstanding|due|paid|unit|net|gross) )?(?:amount|balance|total|subtotal|cost|price|tax|revenue)(?: \(usd\))?$/i;
const dollars = /^(-?)\$((?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{1,2})?)$/;

function evidenceCell(value: SpreadsheetCell | undefined, header: string): SpreadsheetCell {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    throw new ToolInputError(`A source row is missing a value for “${header}”. Include one value for every destination column.`);
  }
  if (typeof value !== "string") return value;
  if (/\p{Cf}/u.test(value) || value.includes(REMOVED_MARKER) || neutralizeInstructions(value).warnings.length) {
    throw new ToolInputError(`A value in “${header}” contains instruction-like or invisible text. Provide a clean value before appending.`);
  }
  const currency = moneyHeader.test(header) ? dollars.exec(value.trim()) : undefined;
  return currency ? csvValue(currency[1] + currency[2].replaceAll(",", "")) : value;
}

/** Read rows by their actual headers and keep the destination's column order. */
export function mapSourceTable(table: SpreadsheetCell[][], headers: readonly string[]): SpreadsheetCell[][] | undefined {
  const sourceHeaders = table[0]?.map(value => typeof value === "string" ? headerKey(value) : "") ?? [];
  const positions = headers.map(header => sourceHeaders.indexOf(headerKey(header)));
  if (positions.some(index => index < 0)) return;
  if (positions.some(index => sourceHeaders.indexOf(sourceHeaders[index], index + 1) !== -1)) {
    throw new ToolInputError("The source table repeats a destination column name. Use unique source headers.");
  }
  return table.slice(1).filter(row => row.some(value => value !== null && value !== ""))
    .map(row => {
      if (row.length > sourceHeaders.length) throw new ToolInputError("A source table row has more cells than its header. Fix the row before appending.");
      return positions.map((index, column) => evidenceCell(row[index], headers[column]));
    });
}

function inlineTables(text: string, headers: readonly string[]): SpreadsheetCell[][][] {
  const tables: SpreadsheetCell[][][] = [];
  for (const [delimiter, expression] of [["|", /^\s*\|.+\|\s*$/], ["\t", /\t/], [",", /,/]] as const) {
    let block: string[] = [];
    const finish = () => {
      if (block.length < 2) { block = []; return; }
      let rows: string[][];
      if (delimiter === "|") {
        rows = block.map(line => line.trim().slice(1, -1).split(/(?<!\\)\|/).map(value => value.trim().replaceAll("\\|", "|")));
        if (!rows[1].every(value => /^:?-{3,}:?$/.test(value))) { block = []; return; }
        rows.splice(1, 1);
      } else {
        try { rows = parse(block.join("\n"), { delimiter, relax_column_count: true, trim: true, max_record_size: 20_000 }); }
        catch { block = []; return; }
      }
      block = [];
      const mapped = mapSourceTable(rows.map((row, index) => index === 0 ? row : row.map(csvValue)), headers);
      if (mapped) tables.push(mapped);
    };
    for (const line of text.split(/\r?\n/)) {
      if (expression.test(line)) block.push(line);
      else finish();
    }
    finish();
  }
  return tables;
}

const labelPattern = /(?:^|[,;|])\s*(?:[-*•]\s+)?([\p{L}][\p{L}\p{N} ._/#()%-]{0,79}?)\s*:\s*/gu;

function readLabelLine(line: string, wanted: ReadonlySet<string>): Map<string, SpreadsheetCell> {
  const fields = new Map<string, SpreadsheetCell>();
  const labels = [...line.matchAll(labelPattern)];
  for (const [index, match] of labels.entries()) {
    const label = headerKey(match[1]);
    if (!wanted.has(label)) continue;
    if (fields.has(label)) throw new ToolInputError(`A source row repeats the label “${match[1]}”.`);
    const raw = line.slice(match.index + match[0].length, labels[index + 1]?.index).trim();
    fields.set(label, csvValue(raw));
  }
  return fields;
}

/** Match explicit field labels and values. A plain paragraph cannot authorize a guessed row. */
export function rowsFromText(text: string, headers: readonly string[], envelope: ReadonlyMap<string, SpreadsheetCell> = new Map()): SpreadsheetCell[][] {
  if (text.length > 48_000) throw new ToolInputError("The source is too large for an exact row preview. Send a smaller extract.");
  const tables = inlineTables(text, headers);
  if (tables.length > 1) throw new ToolInputError("More than one table matches the destination. Provide one source table at a time.");
  if (tables.length === 1) return tables[0];
  const labels = headers.map(headerKey);
  const wanted = new Set(labels);
  const rows: SpreadsheetCell[][] = [];
  let fields = new Map<string, SpreadsheetCell>();
  const complete = (row: ReadonlyMap<string, SpreadsheetCell>) => labels.every(label => row.has(label) || envelope.has(label));
  const addRow = (values: ReadonlyMap<string, SpreadsheetCell>) => {
    rows.push(labels.map((label, i) => evidenceCell(values.has(label) ? values.get(label) : envelope.get(label), headers[i])));
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (fields.size) addRow(fields);
      fields = new Map();
      continue;
    }
    const next = readLabelLine(line, wanted);
    if (fields.size && next.size && complete(fields) && complete(next)) {
      addRow(fields);
      fields = new Map();
    }
    for (const [label, value] of next) {
      if (fields.has(label)) throw new ToolInputError(`A source row repeats “${headers[labels.indexOf(label)]}”. Separate multiple rows with a blank line.`);
      fields.set(label, value);
    }
  }
  if (fields.size) addRow(fields);
  if (!rows.length && complete(fields)) addRow(fields);
  return rows;
}

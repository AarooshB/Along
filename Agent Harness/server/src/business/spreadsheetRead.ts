import { posix } from "node:path";
import { parse } from "csv-parse/sync";
import { ToolInputError } from "../harness/toolRegistry";
import { decodeUtf8, readOfficeArchive, readOfficeXml } from "./officeArchive";

export type SpreadsheetCell = string | number | boolean | null;
export interface SpreadsheetTable {
  name: string;
  rows: SpreadsheetCell[][];
  hasFormulas: boolean;
  unavailableCells?: Array<{ row: number; column: number }>;
}

const MAX_ROWS = 10_000;
const MAX_COLUMNS = 100;
const MAX_CELLS = 100_000;
const MAX_SHEETS = 12;
const MAX_CELL_TEXT = 32_768;
const MAX_INPUT_BYTES = 5 * 1024 * 1024;

export function csvValue(text: string): SpreadsheetCell {
  if (text === "") return null;
  // Preserve zero-padded labels, account numbers and strings outside safe numeric precision.
  if (!/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)) return text;
  const value = Number(text);
  if (Number.isSafeInteger(value) && /^[+-]?\d+$/.test(text)) return value;
  return Number.isFinite(value) && text.replace(/\D/g, "").length <= 15 ? value : text;
}

function readCsv(name: string, bytes: Buffer, signal?: AbortSignal): SpreadsheetTable {
  const rows: SpreadsheetCell[][] = [];
  let cells = 0;
  try {
    parse(decodeUtf8(bytes), {
      max_record_size: 3 * MAX_CELL_TEXT,
      relax_column_count: true,
      on_record: (row: string[]) => {
        signal?.throwIfAborted();
        cells += row.length;
        if (rows.length >= MAX_ROWS || row.length > MAX_COLUMNS || cells > MAX_CELLS) {
          throw new ToolInputError("The CSV exceeds the supported row, column or cell count.");
        }
        if (row.some((field) => field.length > MAX_CELL_TEXT)) throw new ToolInputError("A CSV field exceeds the text limit.");
        rows.push(row.map(csvValue));
        return null;
      },
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ToolInputError) throw error;
    throw new ToolInputError("The CSV contains invalid rows or quoting.");
  }
  return { name: posix.basename(name, posix.extname(name)), rows, hasFormulas: false };
}

interface SheetInfo { name: string; relationship: string }

function workbookInfo(archive: Map<string, Buffer>, signal?: AbortSignal): { sheets: SheetInfo[]; date1904: boolean } {
  const sheets: SheetInfo[] = [];
  let date1904 = false;
  readOfficeXml(archive.get("xl/workbook.xml"), {
    open(tag, attrs) {
      if (tag === "workbookPr") date1904 = /^(?:1|true)$/i.test(attrs.date1904 ?? "");
      if (tag !== "sheet") return;
      const id = Object.keys(attrs).find((key) => key.endsWith(":id"));
      if (!id || !attrs.name || attrs.name.length > 100 || sheets.some((sheet) => sheet.name === attrs.name)) {
        throw new ToolInputError("The workbook contains invalid sheet names or relationships.");
      }
      if (sheets.length >= MAX_SHEETS) throw new ToolInputError("The workbook has too many sheets.");
      sheets.push({ name: attrs.name, relationship: attrs[id] });
    },
  }, signal);
  if (!sheets.length) throw new ToolInputError("The workbook has no worksheets.");
  return { sheets, date1904 };
}

function sheetRelationships(bytes: Buffer | undefined, signal?: AbortSignal): Map<string, string> {
  const paths = new Map<string, string>();
  readOfficeXml(bytes, {
    open(tag, attrs) {
      if (tag !== "Relationship" || !attrs.Type?.endsWith("/worksheet") || attrs.TargetMode === "External") return;
      if (!attrs.Target || !attrs.Id || paths.has(attrs.Id)) throw new ToolInputError("The workbook contains invalid worksheet relationships.");
      const path = posix.normalize(attrs.Target.startsWith("/") ? attrs.Target.slice(1) : `xl/${attrs.Target}`);
      if (!/^xl\/worksheets\/[^/\\]+\.xml$/i.test(path)) throw new ToolInputError("The workbook points to an unsupported worksheet path.");
      paths.set(attrs.Id, path);
    },
  }, signal);
  return paths;
}

function readSharedStrings(bytes: Buffer | undefined, signal?: AbortSignal): string[] {
  if (!bytes) return [];
  const strings: string[] = [];
  let current: string | undefined;
  let insideText = false;
  readOfficeXml(bytes, {
    open(tag) {
      if (tag === "si") current = "";
      if (tag === "t") insideText = true;
    },
    text(value) { if (current !== undefined && insideText) current += value; },
    close(tag) {
      if (tag === "t") insideText = false;
      if (tag !== "si" || current === undefined) return;
      if (strings.length >= MAX_CELLS || current.length > MAX_CELL_TEXT) {
        throw new ToolInputError("The workbook exceeds the supported shared text limit.");
      }
      strings.push(current);
      current = undefined;
    },
  }, signal);
  return strings;
}

type DateStyle = "date" | "time" | "datetime";

function readDateStyles(bytes: Buffer | undefined, signal?: AbortSignal): Array<DateStyle | undefined> {
  if (!bytes) return [];
  const codes = new Map<number, string>();
  const formats: number[] = [];
  let insideStyles = false;
  readOfficeXml(bytes, {
    open(tag, attrs) {
      if (tag === "numFmt" && attrs.formatCode) codes.set(Number(attrs.numFmtId), attrs.formatCode);
      if (tag === "cellXfs") insideStyles = true;
      if (tag === "xf" && insideStyles) formats.push(Number(attrs.numFmtId));
    },
    close(tag) { if (tag === "cellXfs") insideStyles = false; },
  }, signal);
  return formats.map((id) => {
    if (id === 22) return "datetime";
    if ((id >= 18 && id <= 21) || (id >= 45 && id <= 47)) return "time";
    if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return "date";
    const code = (codes.get(id) ?? "").replace(/"[^"]*"|\\.|\[(?![hms]+\])[^\]]*\]/gi, "").split(";")[0];
    const date = /[yd]/i.test(code) || (/m{3,}/i.test(code) && !/[hs]/i.test(code));
    const time = /[hs]/i.test(code);
    if (date && time) return "datetime";
    if (date) return "date";
    return time ? "time" : undefined;
  });
}

function formatExcelDate(value: number, style: DateStyle, date1904: boolean): SpreadsheetCell {
  if (value < 0 || value > 2_958_465) return value;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, value < 60 ? 31 : 30);
  const iso = new Date(epoch + Math.round(value * 86_400_000)).toISOString();
  if (style === "date") return iso.slice(0, 10);
  if (style === "time") return iso.slice(11, 19);
  return iso;
}

interface OpenCell {
  column: number;
  type: string;
  style: number;
  value: string;
  text: string;
  formula?: boolean;
  part?: "value" | "text";
}

function cellValue(cell: OpenCell, strings: string[], styles: Array<DateStyle | undefined>, date1904: boolean): SpreadsheetCell {
  if (cell.type === "inlineStr") return cell.text || null;
  if (!cell.value || cell.type === "e") return null;
  if (cell.type === "s") {
    if (!/^\d+$/.test(cell.value) || strings[Number(cell.value)] === undefined) {
      throw new ToolInputError("The workbook contains an invalid shared string reference.");
    }
    return strings[Number(cell.value)];
  }
  if (cell.type === "str" || cell.type === "d") return cell.value;
  if (cell.type === "b") return cell.value === "1" || cell.value === "true";
  const value = Number(cell.value);
  if (!Number.isFinite(value)) throw new ToolInputError("The workbook contains an invalid numeric cell.");
  const style = styles[cell.style];
  return style ? formatExcelDate(value, style, date1904) : value;
}

function readSheet(
  bytes: Buffer | undefined, info: SheetInfo, strings: string[], styles: Array<DateStyle | undefined>,
  date1904: boolean, budget: { cells: number; rows: number }, signal?: AbortSignal,
): SpreadsheetTable {
  const rows: SpreadsheetCell[][] = [];
  const unavailableCells: NonNullable<SpreadsheetTable["unavailableCells"]> = [];
  let row: SpreadsheetCell[] | undefined;
  let cell: OpenCell | undefined;
  let hasFormulas = false;
  readOfficeXml(bytes, {
    open(tag, attrs) {
      if (tag === "row") {
        const n = attrs.r === undefined ? rows.length + 1 : Number(attrs.r);
        if (!Number.isSafeInteger(n) || n <= rows.length || n > MAX_ROWS || (budget.rows += n - rows.length) > MAX_ROWS) {
          throw new ToolInputError("The workbook exceeds the supported row count or contains invalid row references.");
        }
        while (rows.length + 1 < n) rows.push([]);
        row = [];
        rows.push(row);
      }
      if (tag === "c" && row) {
        const reference = attrs.r === undefined ? undefined : /^([A-Z]{1,3})([1-9]\d*)$/i.exec(attrs.r);
        if (attrs.r !== undefined && (!reference || Number(reference[2]) !== rows.length)) {
          throw new ToolInputError("The workbook contains an invalid cell reference.");
        }
        const column = reference
          ? [...reference[1].toUpperCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1
          : row.length;
        if (column >= MAX_COLUMNS || column < row.length || ++budget.cells > MAX_CELLS) {
          throw new ToolInputError("The workbook exceeds the supported column or cell count or contains unordered cell references.");
        }
        cell = { column, type: attrs.t ?? "n", style: Number(attrs.s), value: "", text: "" };
      }
      if (!cell) return;
      if (tag === "v") cell.part = "value";
      if (tag === "t" && cell.type === "inlineStr") cell.part = "text";
      if (tag === "f") {
        hasFormulas = true;
        cell.formula = true;
      }
    },
    text(value) { if (cell?.part) cell[cell.part] += value; },
    close(tag) {
      if (tag === "row") row = undefined;
      if (!cell || !row) return;
      if (tag === "v" || tag === "t") cell.part = undefined;
      if (tag !== "c") return;
      if (cell.value.length > MAX_CELL_TEXT || cell.text.length > MAX_CELL_TEXT) {
        throw new ToolInputError("A workbook cell exceeds the text limit.");
      }
      const value = cellValue(cell, strings, styles, date1904);
      // A missing formula result or Excel error is unknown, which is different from a blank cell.
      if (cell.type === "e" || (cell.formula && value === null)) unavailableCells.push({ row: rows.length, column: cell.column });
      while (row.length < cell.column) row.push(null);
      row.push(value);
      cell = undefined;
    },
  }, signal);
  return { name: info.name, rows, hasFormulas, ...(unavailableCells.length ? { unavailableCells } : {}) };
}

/** Read values only. Formulas and external relationships are never executed. */
export async function parseSpreadsheet(name: string, bytes: Buffer, signal?: AbortSignal): Promise<SpreadsheetTable[]> {
  signal?.throwIfAborted();
  if (!bytes.length || bytes.length > MAX_INPUT_BYTES) throw new ToolInputError("The spreadsheet must be between 1 byte and 5 MiB.");
  const extension = posix.extname(name).toLowerCase();
  if (extension === ".csv") return [readCsv(name, bytes, signal)];
  if (extension !== ".xlsx") throw new ToolInputError("Provide a CSV or XLSX spreadsheet.");
  const archive = await readOfficeArchive(bytes, signal);
  const { sheets, date1904 } = workbookInfo(archive, signal);
  const paths = sheetRelationships(archive.get("xl/_rels/workbook.xml.rels"), signal);
  const strings = readSharedStrings(archive.get("xl/sharedStrings.xml"), signal);
  const styles = readDateStyles(archive.get("xl/styles.xml"), signal);
  const budget = { cells: 0, rows: 0 };
  return sheets.map((sheet) => {
    const path = paths.get(sheet.relationship);
    return readSheet(path ? archive.get(path) : undefined, sheet, strings, styles, date1904, budget, signal);
  });
}

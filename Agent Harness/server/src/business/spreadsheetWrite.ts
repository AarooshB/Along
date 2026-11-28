import JSZip from "jszip";
import type { SpreadsheetCell } from "./spreadsheetRead";

export const SPREADSHEET_MIME = {
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export const xmlText = (value: string) => value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, "")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("\r", "&#13;");

export function csvText(value: SpreadsheetCell): string {
  const text = value === null ? "" : String(value);
  const looksLikeFormula = /^[\s\uFEFF]*[=+\-@]/u.test(text.normalize("NFKC")) || /^[\t\r\n]/.test(text);
  return typeof value === "string" && looksLikeFormula ? `'${text}` : text;
}

function cellRef(index: number): string {
  let column = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    column = String.fromCharCode(65 + (n - 1) % 26) + column;
  }
  return column;
}

export async function encodeSpreadsheet(format: "xlsx" | "csv", rows: SpreadsheetCell[][]): Promise<Buffer> {
  if (format === "csv") {
    const quoted = (value: SpreadsheetCell) => '"' + csvText(value).replaceAll('"', '""') + '"';
    return Buffer.from(rows.map((row) => row.map(quoted).join(",")).join("\r\n") + "\r\n");
  }
  const zip = new JSZip();
  const add = (name: string, content: string) => zip.file(name, content, { createFolders: false, date: new Date(Date.UTC(1980, 0, 1)) });
  const relationships = "http://schemas.openxmlformats.org/package/2006/relationships";
  const offices = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const content = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
  add("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="' + content + 'sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="' + content + 'worksheet+xml"/></Types>');
  add("_rels/.rels", '<Relationships xmlns="' + relationships + '"><Relationship Id="rId1" Type="' +
    offices + '/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  add("xl/workbook.xml", '<workbook xmlns="' + spreadsheet + '" xmlns:r="' + offices +
    '"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>');
  add("xl/_rels/workbook.xml.rels", '<Relationships xmlns="' + relationships + '"><Relationship Id="rId1" Type="' +
    offices + '/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  const body = rows.map((row, index) => {
    const rowNumber = index + 1;
    const cells = row.map((value, col) => {
      const start = '<c r="' + cellRef(col) + rowNumber + '"';
      if (value === null) return start + '/>';
      if (typeof value === "number") return start + '><v>' + value + '</v></c>';
      if (typeof value === "boolean") return start + ' t="b"><v>' + Number(value) + '</v></c>';
      return start + ' t="inlineStr"><is><t xml:space="preserve">' + xmlText(value) + '</t></is></c>';
    });
    return '<row r="' + rowNumber + '">' + cells.join("") + '</row>';
  });
  add("xl/worksheets/sheet1.xml", '<worksheet xmlns="' + spreadsheet + '"><sheetData>' + body.join("") + '</sheetData></worksheet>');
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

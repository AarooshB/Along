import { Worker } from "node:worker_threads";
import { ServiceError } from "../contracts/errors";
import { ToolInputError } from "../harness/toolRegistry";
import { readOfficeArchive, readOfficeXml } from "./officeArchive";
import { readScans } from "./ocr";

// Bounded by MAX_CHUNKS (600) × MAX_EXCERPT (850) in files.ts; text past this is not searchable and the file is marked truncated.
export const MAX_INDEX_TEXT = 500_000;

export interface SourceSection { location: string; text: string }

interface PdfText {
  title?: string;
  pages: number;
  sections: SourceSection[];
  truncated: boolean;
  ocrPages?: number[];
  unreadPages?: number[];
}

type ParsedPdf = PdfText & { scanCandidates: number[] };

let activePdfReaders = 0;

/** A small isolated reader can be terminated even if a hostile PDF stalls its parser. */
export async function readPdfText(bytes: Buffer, signal?: AbortSignal): Promise<PdfText> {
  const { scanCandidates, ...pdf } = await parsePdf(bytes, signal);
  if (!scanCandidates.length) return pdf;
  let recognized: Map<number, string>;
  try {
    recognized = await readScans(bytes, scanCandidates, signal);
  } catch (err) {
    signal?.throwIfAborted();
    if (!pdf.sections.length) throw err;
    recognized = new Map();
  }
  const unread = scanCandidates.filter(page => !recognized.has(page));
  if (!pdf.sections.length && !recognized.size) {
    throw new ToolInputError("I couldn't read text on any PDF page. Try a clearer scan or a PDF with selectable text.");
  }
  const byPage = new Map(pdf.sections.map(section => [section.location, section.text]));
  for (const [page, text] of recognized) {
    const key = `Page ${page}`;
    const native = byPage.get(key);
    byPage.set(key, native && !text.includes(native) ? native + "\n" + text : text);
  }
  const sections: SourceSection[] = [];
  let remaining = 180_000;
  for (let i = 1; i <= Math.min(80, pdf.pages); i++) {
    const location = `Page ${i}`;
    const text = byPage.get(location);
    if (!text) continue;
    if (text.length > remaining) pdf.truncated = true;
    if (remaining) sections.push({ location, text: text.slice(0, remaining) });
    remaining -= Math.min(text.length, remaining);
  }
  return { ...pdf, sections, ocrPages: [...recognized.keys()],
    ...(unread.length ? { unreadPages: unread, truncated: true } : {}) };
}

async function parsePdf(bytes: Buffer, signal?: AbortSignal): Promise<ParsedPdf> {
  if (!bytes.subarray(0, 1_024).includes("%PDF-")) throw new ToolInputError("The file is missing a PDF header.");
  signal?.throwIfAborted();
  if (activePdfReaders >= 2) throw new ServiceError("unavailable", "PDF reading is busy. Try again shortly.");
  const worker = new Worker(new URL("./pdfTextWorker.mjs", import.meta.url), {
    workerData: Uint8Array.from(bytes),
    resourceLimits: { maxOldGenerationSizeMb: 80, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  activePdfReaders++;
  const deadline = AbortSignal.timeout(8_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<ParsedPdf>((resolve, reject) => {
      abort = () => reject(signal?.aborted ? signal.reason : new ToolInputError("PDF parsing exceeded its time limit."));
      if (stop.aborted) return abort();
      stop.addEventListener("abort", abort, { once: true });
      const fail = () => reject(new ToolInputError("The PDF could not be opened safely. Encrypted and malformed PDFs are unsupported."));
      worker.once("error", fail);
      worker.once("exit", fail);
      worker.once("message", ({ result }: { result?: ParsedPdf }) => result ? resolve(result) : fail());
    });
  } finally {
    if (abort) stop.removeEventListener("abort", abort);
    await worker.terminate().catch(() => undefined);
    activePdfReaders--;
  }
}

interface DocxText {
  title?: string;
  paragraphs: number;
  sections: SourceSection[];
  truncated: boolean;
}

export async function readDocxText(bytes: Buffer, signal?: AbortSignal): Promise<DocxText> {
  const archive = await readOfficeArchive(bytes, signal);
  const sections: SourceSection[] = [];
  const references = new Map<string, "header" | "footer">();
  const wholeCharacters = (text: string) => text.replace(/[\uD800-\uDBFF]$/, "");
  let title: string | undefined;
  let paragraphs = 0;
  let remaining = MAX_INDEX_TEXT;
  let truncated = false;

  function readPart(path: string, root: "document" | "hdr" | "ftr", prefix = "") {
    const blocks: Array<SourceSection & { tag: "p" | "tr"; hasCell?: boolean; hasParagraph?: boolean }> = [];
    const tables: Array<{ number: number; rows: number }> = [];
    let tableNumber = 0, paragraphNumber = 0;
    let readingText = false, first = true;
    function append(value: string) {
      const current = blocks.at(-1);
      if (!current) return;
      if (value.length > remaining) {
        current.text += wholeCharacters(value.slice(0, remaining));
        remaining = 0;
        truncated = true;
      } else {
        current.text += value;
        remaining -= value.length;
      }
    }
    readOfficeXml(archive.get(path), {
      open(tag, attrs) {
        if (first && tag !== root) throw new ToolInputError("The file does not contain a Word document.");
        first = false;
        if (root === "document" && (tag === "headerReference" || tag === "footerReference")) {
          const id = Object.keys(attrs).find(key => key.endsWith(":id"));
          if (id) references.set(attrs[id], tag === "headerReference" ? "header" : "footer");
          else truncated = true;
        }
        // Search a table row as one excerpt so a price stays with its service.
        const current = blocks.at(-1);
        if (tag === "tbl") tables.push({ number: ++tableNumber, rows: 0 });
        if (tag === "tr" && tables.length) {
          const table = tables.at(-1)!;
          blocks.push({ tag, location: `${prefix}Table ${table.number} row ${++table.rows}`, text: "" });
        }
        if (tag === "tc" && current?.tag === "tr") {
          if (current.hasCell) append("\t");
          current.hasCell = true;
          current.hasParagraph = false;
        }
        if (tag === "p") {
          paragraphs++;
          paragraphNumber++;
          if (current?.tag === "tr") {
            if (current.hasParagraph) append("\n");
            current.hasParagraph = true;
          } else blocks.push({ tag, location: `${prefix}Paragraph ${paragraphNumber}`, text: "" });
        }
        if (tag === "t") readingText = true;
        if (tag === "tab") append("\t");
        if (tag === "br" || tag === "cr") append("\n");
      },
      text(value) { if (readingText) append(value); },
      close(tag) {
        if (tag === "t") readingText = false;
        if (tag === "tbl") tables.pop();
        if (blocks.at(-1)?.tag !== tag) return;
        const { location, text } = blocks.pop()!;
        if (!text.trim()) return;
        if (sections.length < 10_000) sections.push({ location, text });
        else truncated = true;
      },
    }, signal);
  }

  readPart("word/document.xml", "document");
  // Read only parts referenced by the document, once even across repeated sections.
  const relationships = archive.get("word/_rels/document.xml.rels");
  if (references.size && relationships) {
    const seen = new Set<string>();
    let headers = 0, footers = 0;
    readOfficeXml(relationships, {
      open(tag, attrs) {
        if (tag !== "Relationship") return;
        const kind = references.get(attrs.Id);
        if (!kind || !attrs.Type?.endsWith("/" + kind) || attrs.TargetMode === "External" || !attrs.Target) return;
        const path = attrs.Target.startsWith("/") ? attrs.Target.slice(1) : "word/" + attrs.Target.replace(/^\.\//, "");
        if (!/^word\/[^/\\]+\.xml$/i.test(path) || !archive.has(path)) return;
        references.delete(attrs.Id);
        if (seen.has(path)) return;
        seen.add(path);
        if (kind === "header") readPart(path, "hdr", `Header ${++headers} · `);
        else readPart(path, "ftr", `Footer ${++footers} · `);
      },
    }, signal);
  }
  if (references.size) truncated = true;
  const properties = archive.get("docProps/core.xml");
  if (properties) {
    let readingTitle = false;
    readOfficeXml(properties, {
      open(tag) { if (tag === "title") readingTitle = true; },
      text(value) { if (readingTitle) title = `${title ?? ""}${value}`.slice(0, 240); },
      close(tag) { if (tag === "title") readingTitle = false; },
    }, signal);
  }
  return { title: title && wholeCharacters(title), sections, paragraphs, truncated };
}

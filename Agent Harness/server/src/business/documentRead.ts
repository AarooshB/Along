import { Worker } from "node:worker_threads";
import { ServiceError } from "../contracts/errors";
import { ToolInputError } from "../harness/toolRegistry";
import { readOfficeArchive, readOfficeXml } from "./officeArchive";

// Bounded by MAX_CHUNKS (600) × MAX_EXCERPT (850) in files.ts; text past this is not searchable and the file is marked truncated.
export const MAX_INDEX_TEXT = 500_000;

export interface SourceSection { location: string; text: string }

interface PdfText {
  title?: string;
  pages: number;
  sections: SourceSection[];
  truncated: boolean;
}

let activePdfReaders = 0;

/** A small isolated reader can be terminated even if a hostile PDF stalls its parser. */
export async function readPdfText(bytes: Buffer, signal?: AbortSignal): Promise<PdfText> {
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
    return await new Promise<PdfText>((resolve, reject) => {
      abort = () => reject(signal?.aborted ? signal.reason : new ToolInputError("PDF parsing exceeded its time limit."));
      if (stop.aborted) return abort();
      stop.addEventListener("abort", abort, { once: true });
      const fail = () => reject(new ToolInputError("The PDF could not be opened safely. Encrypted and malformed PDFs are unsupported."));
      worker.once("error", fail);
      worker.once("exit", fail);
      worker.once("message", ({ result }: { result?: PdfText }) => result ? resolve(result) : fail());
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
  const paragraphs: Array<{ number: number; text: string }> = [];
  let current: (typeof paragraphs)[number] | undefined;
  let title: string | undefined;
  let readingText = false;
  let number = 0;
  let textLength = 0;
  let insideDocument = false;
  let truncated = false;
  const append = (value: string) => {
    if (!current) return;
    const section = value.slice(0, Math.max(0, MAX_INDEX_TEXT - textLength));
    current.text += section;
    textLength += section.length;
    if (section.length < value.length) truncated = true;
  };
  readOfficeXml(archive.get("word/document.xml"), {
    open(tag) {
      if (tag === "document") insideDocument = true;
      if (tag === "p" && insideDocument) {
        current = { number: ++number, text: "" };
        paragraphs.push(current);
      }
      if (tag === "t") readingText = true;
      if (tag === "tab") append("\t");
      if (tag === "br" || tag === "cr") append("\n");
    },
    text(value) { if (readingText) append(value); },
    close(tag) {
      if (tag === "t") readingText = false;
      if (tag !== "p") return;
      const closed = paragraphs.pop();
      if (closed?.text.trim() && sections.length < 10_000) {
        sections.push({ location: `Paragraph ${closed.number}`, text: closed.text });
      }
      if (closed?.text.trim() && sections.length >= 10_000) truncated = true;
      current = paragraphs.at(-1);
    },
  }, signal);
  if (!insideDocument) throw new ToolInputError("The file does not contain a Word document.");
  const properties = archive.get("docProps/core.xml");
  if (properties) {
    let readingTitle = false;
    readOfficeXml(properties, {
      open(tag) { if (tag === "title") readingTitle = true; },
      text(value) { if (readingTitle) title = `${title ?? ""}${value}`.slice(0, 240); },
      close(tag) { if (tag === "title") readingTitle = false; },
    }, signal);
  }
  return { title, sections, paragraphs: number, truncated };
}

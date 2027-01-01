import { once } from "node:events";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import PDFDocument from "pdfkit";
import { z } from "zod";
import { defineTool, ToolInputError, type ToolRegistry } from "../harness/toolRegistry";
import type { ToolContext, ToolVerification } from "../harness/types";
import { readDocxText, readPdfText } from "./documentRead";
import { decodeUtf8 } from "./officeArchive";
import { artifactRefSchema, type ArtifactRef, type ArtifactWorkspace } from "./workspace";

const formats = ["md", "txt", "docx", "pdf"] as const;
const mime = {
  md: "text/markdown",
  txt: "text/plain",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
} as const;

const templates = {
  report: { label: "Business report", headings: ["Overview", "Findings", "Next steps"] },
  meeting_summary: { label: "Meeting summary", headings: ["Discussion", "Decisions", "Action items"] },
  instructions: { label: "Employee instructions", headings: ["Purpose", "Instructions", "Checks"] },
  onboarding: { label: "Onboarding guide", headings: ["Welcome", "Getting started", "Support"] },
  proposal: { label: "Business proposal", headings: ["Objective", "Scope", "Terms"] },
  invoice: { label: "Invoice", headings: ["Invoice details", "Line items", "Payment terms"] },
  sop: { label: "Standard operating procedure", headings: ["Purpose", "Procedure", "Verification"] },
  weekly_summary: { label: "Weekly summary", headings: ["Highlights", "Open items", "Next week"] },
  comparison: { label: "Research comparison", headings: ["Scope", "Comparison", "Conclusion"] },
};

const documentInput = z.strictObject({
  title: z.string().trim().min(1).max(120).regex(/^[^\p{Cc}]+$/u),
  format: z.enum(formats).default("md"),
  template: z.enum(["report", "meeting_summary", "instructions", "onboarding", "proposal", "invoice", "sop", "weekly_summary", "comparison"]).optional(),
  sections: z.array(z.strictObject({
    heading: z.string().trim().max(100).regex(/^[^\p{Cc}]*$/u).optional(),
    content: z.string().trim().min(1).max(4_000),
  })).min(1).max(16),
  sources: z.array(z.string().trim().min(1).max(400).regex(/^[^\p{Cc}]+$/u)).max(10).optional(),
});

export type DocumentInput = z.infer<typeof documentInput>;

export interface DocumentProvider {
  readonly name: string;
  readonly capabilities: readonly string[];
  health(): { ok: boolean; detail?: string };
  create(input: DocumentInput, ctx: ToolContext): Promise<ArtifactRef>;
  verify(input: DocumentInput, artifact: ArtifactRef, ctx: ToolContext): Promise<ToolVerification>;
  recover(input: DocumentInput, ctx: ToolContext): ArtifactRef | undefined | Promise<ArtifactRef | undefined>;
}

interface Layout {
  title: string;
  label?: string;
  sections: Array<{ heading?: string; content: string }>;
}

function documentLayout(input: DocumentInput): Layout {
  const template = input.template ? templates[input.template] : undefined;
  const sections = input.sections.map((section, index) => ({
    ...section,
    heading: section.heading || template?.headings[index],
  }));
  if (input.sources?.length) sections.push({ heading: "Sources", content: input.sources.join("\n") });
  for (const section of sections) {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(section.content)) {
      throw new ToolInputError("Document text contains unsupported control characters.");
    }
  }
  return { title: input.title, label: template?.label, sections };
}

/** Turn model-authored prose into a text document with deterministic headings. */
function plainText(layout: Layout, markdown: boolean): string {
  const escape = (text: string) => markdown
    ? text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/!\[/g, "\\![")
    : text;
  const heading = (text: string, level: number) => markdown
    ? `${"#".repeat(level)} ${escape(text).replace(/[\\`*_\[\]]/g, "\\$&")}` : text;
  const blocks = [heading(layout.title, 1)];
  if (layout.label) blocks.push(escape(layout.label));
  for (const section of layout.sections) {
    if (section.heading) blocks.push(heading(section.heading, 2));
    blocks.push(escape(section.content));
  }
  return `${blocks.join("\n\n")}\n`;
}

function wordDocument(layout: Layout): Promise<Buffer> {
  const children = [new Paragraph({ text: layout.title, heading: HeadingLevel.TITLE })];
  if (layout.label) children.push(new Paragraph({ children: [new TextRun({ text: layout.label, italics: true, color: "465971" })] }));
  for (const section of layout.sections) {
    if (section.heading) children.push(new Paragraph({ text: section.heading, heading: HeadingLevel.HEADING_1 }));
    for (const line of section.content.split(/\r\n?|\n/)) {
      children.push(new Paragraph({ children: [new TextRun(line)], spacing: { after: 120 } }));
    }
  }
  return Packer.toBuffer(new Document({ creator: "Along", title: layout.title, sections: [{ children }] }));
}

async function pdfDocument(layout: Layout, now: Date): Promise<Buffer> {
  const text = plainText(layout, false);
  if (/[^\t\r\n\x20-\x7e\u00a0-\u00ff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/u.test(text)) {
    throw new ToolInputError("The PDF typeface cannot render some characters in this document. Use DOCX, Markdown or plain text.");
  }
  const pdf = new PDFDocument({
    size: "LETTER", margin: 56,
    info: { Title: layout.title, Creator: "Along", CreationDate: now, ModDate: now },
  });
  const chunks: Buffer[] = [];
  pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
  const complete = once(pdf, "end");
  pdf.font("Helvetica-Bold").fontSize(26).fillColor("#18283a").text(layout.title);
  if (layout.label) pdf.moveDown(0.25).font("Helvetica").fontSize(11).fillColor("#465971").text(layout.label);
  pdf.moveDown(1);
  for (const section of layout.sections) {
    if (section.heading) {
      if (pdf.y > pdf.page.height - pdf.page.margins.bottom - 70) pdf.addPage();
      pdf.font("Helvetica-Bold").fontSize(14).fillColor("#18283a").text(section.heading).moveDown(0.25);
    }
    pdf.font("Helvetica").fontSize(11).fillColor("#223044").text(section.content, { lineGap: 3 }).moveDown(0.85);
  }
  pdf.end();
  await complete;
  return Buffer.concat(chunks);
}

function filename(title: string, format: DocumentInput["format"]): string {
  const stem = title.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-")
    .slice(0, 80).replace(/^-+|-+$/g, "");
  return `${stem || "document"}.${format}`;
}

export class LocalDocumentProvider implements DocumentProvider {
  readonly name = "local-documents";
  readonly capabilities = formats;

  constructor(private readonly workspace: ArtifactWorkspace) {}

  health() { return { ok: true }; }

  async create(input: DocumentInput, ctx: ToolContext): Promise<ArtifactRef> {
    const layout = documentLayout(input);
    const { format } = input;
    const bytes = format === "docx" ? await wordDocument(layout) : format === "pdf" ? await pdfDocument(layout, ctx.now)
      : Buffer.from(plainText(layout, format === "md"), "utf8");
    ctx.signal?.throwIfAborted();
    return this.workspace.put(ctx.actor, {
      name: filename(input.title, format), mimeType: mime[format], kind: "document", bytes, operationKey: ctx.operationKey,
    });
  }

  async verify(input: DocumentInput, artifact: ArtifactRef, ctx: ToolContext): Promise<ToolVerification> {
    const { ref, bytes } = this.workspace.read(ctx.actor, artifact.id);
    const { format, title } = input;
    if (ref.sha256 !== artifact.sha256 || ref.kind !== "document" || ref.mimeType !== mime[format] || ref.name !== filename(title, format)) {
      return { status: "uncertain", evidence: { summary: "The saved document did not match the expected metadata." } };
    }
    let readable: boolean;
    if (format === "pdf") {
      const content = await readPdfText(bytes, ctx.signal);
      readable = content.title === title && content.sections.length > 0;
    } else if (format === "docx") {
      const content = await readDocxText(bytes, ctx.signal);
      readable = content.title === title && content.sections.some((section) => section.text.trim() === title);
    } else {
      readable = decodeUtf8(bytes) === plainText(documentLayout(input), format === "md");
    }
    if (!readable) return { status: "uncertain", evidence: { summary: "The document was stored, but reopening it did not verify its content." } };
    return {
      status: "verified",
      evidence: { summary: `Created ${ref.name} and verified it opens.`, artifactId: ref.id, format, size: ref.size },
    };
  }

  recover(_input: DocumentInput, ctx: ToolContext): ArtifactRef | undefined {
    return ctx.operationKey ? this.workspace.findOperation(ctx.actor, ctx.operationKey) : undefined;
  }
}

function requestsDocument(text: string): boolean {
  if (/^\s*(?:what (?:if|happens|would)|how (?:do i|can i|would|should)|should (?:i|we))\b/i.test(text)) return false;
  // A sheet of invoices and a note about a quote do not request an invoice or
  // a quote. Keep explicit second outputs such as "then create a PDF report".
  text = text.replace(/\b(?:sheets?|spreadsheets?|workbooks?|csv|xlsx|e-?mails?|messages?)\s+(?:of|with|about|on|for|listing|tracking)\s+(?:(?:our|the|open|unpaid|paid|overdue|outstanding|customer|all|recent|vendor)\s+)*(?:invoices?|quotes?)\b/gi, " ");
  // Word classes, not phrases: a creation verb plus a document noun.
  const action = /\b(?:creat\w*|mak(?:e|ing)|generat\w*|writ\w*|draft\w*|prepar\w*|produc\w*|compos\w*|export\w*|sav\w*|build|turn|put together|put (?:it|this|that|them|these|those)? ?in(?:to)?|draw up|type up|whip up|throw together|pull together|knock out|bang out|mock up|cook up|come up with|i need|summari[sz]e(?=[^!?\n]*\b(?:into|as) (?:a|an)\b))\b/i;
  const format = /\b(?:document\w*|docs?|word doc\w*|pdf|docx|markdown|plain text|reports?|recaps?|overviews?|summar(?:y|ies)|memos?|minutes|guides?|handbooks?|manuals?|proposals?|invoices?|quotes?|instructions?|procedures?|sop|one.pager|handouts?|flyers?|checklists?|brochures?|newsletters?|announcements?|notices?|letters?|write.up|agenda|price list|catalog(?:ue)?)\b/i;
  const negated = /\b(?:do not|don['’]?t|never|avoid)\s+(?:create|make|generate|write|draft|prepare|produce|compose|export|save)\b/i;
  return action.test(text) && format.test(text) && !negated.test(text);
}

export function registerDocumentTools(registry: ToolRegistry, provider: DocumentProvider): void {
  registry.register(defineTool({
    name: "create_document",
    description: "Save a document with a title and text sections. Formats: md, txt, docx, pdf. Include source references for research.",
    inputSchema: documentInput,
    // Models sometimes supply the singular form for a single citation. Keep the
    // citation and let the same strict schema reject conflicting or malformed values.
    repairArgs: (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("source" in raw) || "sources" in raw) return raw;
      const { source, ...rest } = raw;
      return { ...rest, sources: Array.isArray(source) ? source : [source] };
    },
    outputSchema: artifactRefSchema,
    metadata: { business: true, category: "documents", access: "draft", effect: "local_draft", cost: 3, timeoutMs: 12_000 },
    intent: requestsDocument,
    allowedRoles: ["manager"],
    available: () => provider.health().ok,
    maxCallsPerTurn: 2,
    resultKind: "artifact",
    execute: (input, ctx) => provider.create(input, ctx),
    verify: (input, output, ctx) => provider.verify(input, output, ctx),
    recover: (input, ctx) => provider.recover(input, ctx),
    // A retry ("please create it again") often rewords the sections; the title and format identify the document.
    reconcileKey: (input) => [input.title.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " "), input.format ?? "md"],
    formatForModel: ({ id, name, size }) => JSON.stringify({ artifactId: id, name, size }),
    examples: [{ label: "PDF weekly summary", input: {
      title: "Weekly operations summary", format: "pdf", template: "weekly_summary",
      sections: [{ heading: "Highlights", content: "Four new clients completed onboarding this week." }],
    } }],
  }));
}
